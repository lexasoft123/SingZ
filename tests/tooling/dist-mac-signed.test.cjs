// scripts/dist-mac-signed.sh makes the Developer ID signed + notarized macOS
// build that is handed to people. These tests run the REAL script against
// stubbed `security`, `npm`, `codesign`, `xcrun`, `spctl`, `uname` and
// `openssl` executables on PATH (no Apple account, keychain, notarization
// service or sops involved) and pin its invariants:
//   - CSC_LINK / CSC_KEY_PASSWORD never reach electron-builder;
//   - the notarization variables are set all together or the build never starts;
//   - the temporary keychain is deleted and the search list restored on every
//     path (success, failed build, failed verification, signal);
//   - the produced app is verified, and a failed check fails the command;
//   - no secret appears in the output.
// The negative controls at the end run mutated copies of the script and require
// the same assertions to reject them, so none of them can pass vacuously.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, existsSync, readdirSync, utimesSync,
  realpathSync,
} = require('node:fs')
const { join, resolve, delimiter, dirname } = require('node:path')
const { tmpdir } = require('node:os')
const { spawn, spawnSync } = require('node:child_process')

const repository = resolve(__dirname, '../..')
const realScript = join(repository, 'scripts/dist-mac-signed.sh')
const posixOnly = { skip: process.platform === 'win32' ? 'The script is bash and macOS-only; stubs are POSIX' : false }

const P12_PASSWORD = 'fake-p12-password-Q9'
const KEYCHAIN_PASSWORD = 'fake-kc-password-XYZ'
const MATCH_PASSWORD = 'fake-match-pw-7'
const SECRET_VALUES = [P12_PASSWORD, KEYCHAIN_PASSWORD, MATCH_PASSWORD]
const IDENTITY = 'Developer ID Application: Test Org (USJ7H3X44X)'
const INITIAL_KEYCHAINS = ['/fixture/Library/Keychains/login.keychain-db', '/fixture/Library/Keychains/with space.keychain-db']

const PRELUDE = `const fs = require('node:fs'), path = require('node:path')
const S = process.env.FIX_STATE, args = process.argv.slice(2)
const log = (...entry) => fs.appendFileSync(path.join(S, 'calls.log'), JSON.stringify(entry) + '\\n')
`
const STUBS = {
  uname: `if (args[0] === '-m') console.log(process.env.FIX_ARCH || 'arm64'); else console.log(process.env.FIX_UNAME || 'Darwin')`,
  openssl: `console.log('${KEYCHAIN_PASSWORD}')`,
  security: `log('security', ...args)
const list = path.join(S, 'keychains.txt')
switch (args[0]) {
  case 'list-keychains':
    if (args.includes('-s')) fs.writeFileSync(list, args.slice(args.indexOf('-s') + 1).map((p) => '    "' + p + '"').join('\\n') + '\\n')
    else process.stdout.write(fs.readFileSync(list, 'utf8'))
    break
  case 'create-keychain': fs.writeFileSync(args.at(-1), 'fixture keychain'); break
  case 'delete-keychain':
    if (process.env.FIX_DELETE_SLEEP) require('node:child_process').spawnSync('sleep', [process.env.FIX_DELETE_SLEEP])
    fs.rmSync(args.at(-1), { force: true }); break
  case 'import': if (process.env.FIX_IMPORT_FAIL) { console.error('MAC verification failed'); process.exit(1) } break
  case 'find-identity': process.stdout.write('  1) AAAA "' + (process.env.FIX_IDENTITY || '${IDENTITY}') + '"\\n     1 valid identities found\\n'); break
}`,
  npm: `const env = {}
for (const k of Object.keys(process.env)) if (/^(CSC_|APPLE_|SINGZ_|MATCH_|APP_STORE)/.test(k)) env[k] = process.env[k]
const keychain = process.env.CSC_KEYCHAIN
fs.writeFileSync(path.join(S, 'npm.json'), JSON.stringify({
  args, cwd: process.cwd(), env, umask: require('node:child_process').spawnSync('sh', ['-c', 'umask'], { encoding: 'utf8' }).stdout.trim(),
  keychainExisted: !!keychain && fs.existsSync(keychain),
  searchList: fs.readFileSync(path.join(S, 'keychains.txt'), 'utf8'),
}))
log('npm', ...args)
fs.writeFileSync(path.join(S, 'started'), '')
if (process.env.FIX_NPM_SLEEP) require('node:child_process').spawnSync('sleep', [process.env.FIX_NPM_SLEEP])
if (!process.env.FIX_NO_APP) {
  for (const arch of (process.env.FIX_APP_DIRS || 'mac-arm64').split(',')) {
    const app = path.join('dist', arch, 'SingZ.app')
    fs.mkdirSync(path.join(app, 'Contents/_CodeSignature'), { recursive: true })
    fs.writeFileSync(path.join(app, 'Contents/_CodeSignature/CodeResources'), 'signed ' + Date.now())
  }
  fs.writeFileSync(path.join('dist', 'SingZ-0.0.0-mac-arm64.dmg'), 'dmg')
}
process.exit(Number(process.env.FIX_NPM_EXIT || 0))`,
  codesign: `log('codesign', ...args)
if (args[0] === '--verify') { if (process.env.FIX_VERIFY_FAIL) { console.error('a sealed resource is missing'); process.exit(1) } process.exit(0) }
console.error(process.env.FIX_CODESIGN_INFO || ['Authority=${IDENTITY}', 'Authority=Developer ID Certification Authority', 'flags=0x10000(runtime)', 'TeamIdentifier=USJ7H3X44X'].join('\\n'))`,
  xcrun: `log('xcrun', ...args)
if (process.env.FIX_STAPLER_FAIL) { console.error('does not have a ticket stapled to it'); process.exit(65) }
console.log('The validate action worked!')`,
  spctl: `log('spctl', ...args)
console.error(process.env.FIX_SPCTL || (args.at(-1) + ': accepted\\nsource=Notarized Developer ID\\norigin=${IDENTITY}'))`,
}
const WRAPPER = `#!/bin/sh
# Stands in for scripts/with-apple-secrets.sh: no sops here.
echo "$*" >> "$FIX_STATE/wrap.log"
umask 077
export SINGZ_APPLE_ID_PASSWORD_FILE=/fixture/apple-id-password SINGZ_REVIEW_EMAIL=reviewer@example.invalid \\
  SINGZ_SIGNING_KEYCHAIN_PASSWORD_FILE=/fixture/keychain-password SINGZ_SIGNING_KEYCHAIN_PATH=/fixture/ios.keychain-db
export SINGZ_MAC_P12_PASSWORD='${P12_PASSWORD}' APP_STORE_CONNECT_API_KEY_ID=FAKEKEYID \\
  APP_STORE_CONNECT_API_ISSUER_ID=fake-issuer-id SINGZ_ASC_KEY_PATH="$FIX_STATE/AuthKey.p8" MATCH_PASSWORD='${MATCH_PASSWORD}'
if [ -n "\${FIX_WRAP_OMIT:-}" ]; then unset "$FIX_WRAP_OMIT"; fi
exec "$@"
`

function fixture(t, { mutate, p12 = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'singz-dist-signed-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'checkout')
  const bin = join(directory, 'bin')
  const state = join(directory, 'state')
  for (const dir of [join(root, 'scripts'), join(root, 'dist'), bin, state]) mkdirSync(dir, { recursive: true })
  const script = join(root, 'scripts/dist-mac-signed.sh')
  copyFileSync(realScript, script)
  if (mutate) {
    const before = readFileSync(script, 'utf8')
    const after = mutate(before)
    assert.notEqual(after, before, 'the negative-control mutation must change the script')
    writeFileSync(script, after, { mode: 0o755 })
  }
  writeFileSync(join(root, 'scripts/with-apple-secrets.sh'), WRAPPER, { mode: 0o755 })
  if (p12) {
    mkdirSync(join(root, '.keys'))
    writeFileSync(join(root, '.keys/singz-mac-sign.p12'), 'fixture p12')
  }
  writeFileSync(join(state, 'AuthKey.p8'), 'fixture p8')
  writeFileSync(join(state, 'keychains.txt'), INITIAL_KEYCHAINS.map((p) => `    "${p}"`).join('\n') + '\n')
  for (const [name, body] of Object.entries(STUBS))
    writeFileSync(join(bin, name), `#!${process.execPath}\n${PRELUDE}${body}\n`, { mode: 0o755 })

  const secrets = {
    SINGZ_MAC_P12_PASSWORD: P12_PASSWORD, APP_STORE_CONNECT_API_KEY_ID: 'FAKEKEYID',
    APP_STORE_CONNECT_API_ISSUER_ID: 'fake-issuer-id', SINGZ_ASC_KEY_PATH: join(state, 'AuthKey.p8'),
    MATCH_PASSWORD,
  }
  function environment(extra) {
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^(CSC_|APPLE_|SINGZ_|APP_STORE|MATCH_|FIX_|GIT_)/.test(key)) delete env[key]
    return { ...env, PATH: `${bin}${delimiter}${process.env.PATH}`, TMPDIR: directory, FIX_STATE: state, ...extra }
  }
  const calls = () => (existsSync(join(state, 'calls.log'))
    ? readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
  const searchList = () => readFileSync(join(state, 'keychains.txt'), 'utf8').split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, '')).filter(Boolean)
  function outcome(result) {
    const log = calls()
    const npmFile = join(state, 'npm.json')
    return {
      status: result.status, signal: result.signal, stdout: result.stdout || '', stderr: result.stderr || '', calls: log,
      called: (name) => log.filter((c) => c[0] === name),
      npm: existsSync(npmFile) ? JSON.parse(readFileSync(npmFile, 'utf8')) : null,
      searchList: searchList(),
      keychainFiles: log.filter((c) => c[0] === 'security' && c[1] === 'create-keychain').map((c) => c.at(-1)),
      wrapLog: existsSync(join(state, 'wrap.log')) ? readFileSync(join(state, 'wrap.log'), 'utf8').trim().split('\n') : [],
      leftoverTemp: readdirSync(directory).filter((n) => n.startsWith('singz-signing.')),
    }
  }
  function run({ args = [], env = {}, withSecrets = true, callerUmask } = {}) {
    // callerUmask: start the script from a shell whose umask is known, as a
    // developer's terminal is, so a umask the wrapper tightens can be detected.
    const command = callerUmask ? ['sh', ['-c', 'umask "$1"; shift; exec "$@"', 'sh', callerUmask, 'bash', script, ...args]] : ['bash', [script, ...args]]
    const result = spawnSync(command[0], command[1], {
      cwd: directory, encoding: 'utf8', timeout: 60000,
      env: environment({ ...(withSecrets ? secrets : {}), ...env }),
    })
    return outcome(result)
  }
  return { directory, root, state, secrets, environment, run, outcome, script, bin, stale(arch) {
    const resources = join(root, 'dist', arch, 'SingZ.app/Contents/_CodeSignature')
    mkdirSync(resources, { recursive: true })
    const file = join(resources, 'CodeResources')
    writeFileSync(file, 'old signature')
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(file, old, old)
  } }
}

// --- the assertions that carry the invariants (each is run against a mutated
// script in the negative controls) -------------------------------------------
function assertNoCscLinkOrPassword(o) {
  assert.ok(o.npm, 'the build never ran')
  for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_IDENTITY_AUTO_DISCOVERY'])
    assert.equal(name in o.npm.env, false, `${name} reached electron-builder`)
}
function assertNotarizationAllOrNothing(o) {
  const names = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_TEAM_ID']
  if (!o.npm) return // the build never started: nothing half-set reached it
  const set = names.filter((n) => o.npm.env[n])
  assert.deepEqual(set, names, `half-set notarization environment: ${JSON.stringify(set)}`)
}
function assertCleanedUp(o) {
  assert.deepEqual(o.searchList, INITIAL_KEYCHAINS, 'the keychain search list was not restored')
  for (const file of o.keychainFiles) assert.equal(existsSync(file), false, 'the temporary keychain was not deleted')
  if (o.keychainFiles.length) assert.ok(o.called('security').some((c) => c[1] === 'delete-keychain'), 'security delete-keychain was never run')
  assert.deepEqual(o.leftoverTemp, [], 'the temporary work directory was left behind')
}
function assertNoSecretsPrinted(o) {
  for (const secret of SECRET_VALUES) {
    assert.equal(o.stdout.includes(secret), false, 'a secret was written to stdout')
    assert.equal(o.stderr.includes(secret), false, 'a secret was written to stderr')
  }
}
function assertFailedBuildIsRefused(o) {
  assert.notEqual(o.status, 0, 'a build that failed verification was reported as a success')
}

function assertUmaskRestored(o, expected) {
  assert.ok(o.npm, 'the build never ran')
  assert.equal(parseInt(o.npm.umask, 8), expected, `electron-builder ran under umask ${o.npm.umask}`)
}
// SIGTERM during the build, then a second SIGTERM while the (slowed-down)
// keychain deletion is still running.
async function terminateTwice(f) {
  const child = spawn('bash', [f.script], {
    cwd: f.directory, env: f.environment({ ...f.secrets, FIX_NPM_SLEEP: '1', FIX_DELETE_SLEEP: '1' }), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const closed = new Promise((done) => child.on('close', (code) => done(code)))
  const until = async (condition, what) => {
    for (let waited = 0; !condition(); waited += 25) {
      assert.ok(waited < 15000, what)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  await until(() => existsSync(join(f.state, 'started')), 'the build never started')
  child.kill('SIGTERM')
  await until(() => f.outcome({}).called('security').some((c) => c[1] === 'delete-keychain'), 'cleanup never reached delete-keychain')
  child.kill('SIGTERM')
  const status = await closed
  return f.outcome({ status, stdout, stderr })
}

// --- tests ------------------------------------------------------------------
test('a signed build runs through a private keychain and is verified', posixOnly, (t) => {
  const f = fixture(t)
  const o = f.run({ env: { CSC_LINK: '/ad/hoc/cert.p12', CSC_KEY_PASSWORD: 'caller-password', CSC_IDENTITY_AUTO_DISCOVERY: 'false', APPLE_ID: 'someone', APPLE_API_KEY: 'stale' } })
  assert.equal(o.status, 0, o.stderr)
  // electron-builder: right command, repo root, default host-arch flags.
  assert.deepEqual(o.npm.args, ['run', 'dist', '--', '--mac', '--arm64'])
  assert.equal(realpathSync(o.npm.cwd), realpathSync(f.root))
  assertNoCscLinkOrPassword(o)
  assertNotarizationAllOrNothing(o)
  assert.equal(o.npm.env.CSC_NAME, 'Test Org (USJ7H3X44X)', 'CSC_NAME must be the bare identity name')
  assert.match(o.npm.env.CSC_KEYCHAIN, /singz-signing\.keychain-db$/)
  assert.equal(o.npm.keychainExisted, true)
  // The work directory honours TMPDIR (macOS mktemp -d alone would not), which is
  // also what makes the "left behind" assertions below meaningful.
  assert.ok(o.keychainFiles.length === 1 && o.keychainFiles[0].startsWith(`${f.directory}/singz-signing.`), o.keychainFiles.join())
  assert.equal(o.npm.env.APPLE_API_KEY, f.secrets.SINGZ_ASC_KEY_PATH, 'APPLE_API_KEY is a path to the .p8')
  assert.equal(o.npm.env.APPLE_API_KEY_ID, 'FAKEKEYID')
  assert.equal(o.npm.env.APPLE_API_ISSUER, 'fake-issuer-id')
  assert.equal(o.npm.env.APPLE_TEAM_ID, 'USJ7H3X44X')
  assert.equal('APPLE_ID' in o.npm.env, false, 'a stray Apple ID login must not compete with the API key')
  assert.equal('SINGZ_MAC_P12_PASSWORD' in o.npm.env || 'MATCH_PASSWORD' in o.npm.env, false)
  // the private keychain led the search list while building, the login keychain stayed reachable
  assert.deepEqual(o.npm.searchList.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean).slice(1), INITIAL_KEYCHAINS)
  // import used the .p12 password and the keychain's OWN password for the partition list
  const security = o.called('security')
  assert.ok(security.some((c) => c[1] === 'import' && c.includes('-P') && c[c.indexOf('-P') + 1] === P12_PASSWORD))
  assert.ok(security.some((c) => c[1] === 'set-key-partition-list' && c[c.indexOf('-k') + 1] === KEYCHAIN_PASSWORD))
  // the app this run produced was verified the way a downloader's Gatekeeper sees it
  const app = join('dist', 'mac-arm64', 'SingZ.app')
  assert.ok(o.called('codesign').some((c) => c.slice(1).join(' ') === `--verify --deep --strict ${app}`))
  assert.ok(o.called('xcrun').some((c) => c.slice(1).join(' ') === `stapler validate ${app}`))
  assert.ok(o.called('spctl').some((c) => c.slice(1).join(' ') === `-a -t exec -vv ${app}`))
  assert.match(o.stdout, /Signed and notarized/)
  assertCleanedUp(o)
  assertNoSecretsPrinted(o)
})

test('flags pass through, defaults follow the host architecture, and a non-mac build is refused', posixOnly, (t) => {
  const f = fixture(t)
  const explicit = f.run({ args: ['--mac', '--universal'] })
  assert.equal(explicit.status, 0, explicit.stderr)
  assert.deepEqual(explicit.npm.args, ['run', 'dist', '--', '--mac', '--universal'])
  assertCleanedUp(explicit)

  const intel = fixture(t).run({ env: { FIX_ARCH: 'x86_64' } })
  assert.deepEqual(intel.npm.args, ['run', 'dist', '--', '--mac', '--x64'])

  const wrong = fixture(t).run({ args: ['--linux'] })
  assert.equal(wrong.status, 64)
  assert.match(wrong.stderr, /pass --mac/)
  assert.equal(wrong.calls.length, 0, 'nothing may be touched before the arguments are accepted')
})

test('it refuses to run anywhere but macOS, before touching anything', posixOnly, (t) => {
  const o = fixture(t).run({ env: { FIX_UNAME: 'Linux' } })
  assert.equal(o.status, 1)
  assert.match(o.stderr, /macOS/)
  assert.equal(o.calls.length, 0)
})

test('it wraps itself in with-apple-secrets.sh only when the credentials are not already in the environment', posixOnly, (t) => {
  const f = fixture(t)
  const wrapped = f.run({ withSecrets: false })
  assert.equal(wrapped.status, 0, wrapped.stderr)
  assert.equal(wrapped.wrapLog.length, 1)
  assert.match(wrapped.wrapLog[0], /^bash .*scripts\/dist-mac-signed\.sh$/)
  assert.deepEqual(wrapped.npm.args, ['run', 'dist', '--', '--mac', '--arm64'])
  assertCleanedUp(wrapped)

  const direct = fixture(t).run()
  assert.equal(direct.status, 0, direct.stderr)
  assert.deepEqual(direct.wrapLog, [], 'credentials were already present; the SOPS wrapper must not run again')
})

test('missing or half-set inputs stop the build before anything is created - it never degrades to ad-hoc', posixOnly, (t) => {
  const cases = [
    ['no Developer ID .p12', { p12: false }, {}, /\.p12/],
    ['a store without mac_p12_password', {}, { withSecrets: false, env: { FIX_WRAP_OMIT: 'SINGZ_MAC_P12_PASSWORD' } }, /mac_p12_password/],
    ['an empty issuer id (half-set notarization)', {}, { env: { SINGZ_MAC_SIGNED_INNER: '1', APP_STORE_CONNECT_API_ISSUER_ID: '' } }, /ISSUER_ID/],
    ['an empty key id (half-set notarization)', {}, { env: { SINGZ_MAC_SIGNED_INNER: '1', APP_STORE_CONNECT_API_KEY_ID: '' } }, /KEY_ID/],
    ['a missing .p8 file', {}, { env: { SINGZ_MAC_SIGNED_INNER: '1', SINGZ_ASC_KEY_PATH: '/nonexistent/AuthKey.p8' } }, /\.p8/],
  ]
  for (const [name, options, runOptions, message] of cases) {
    const o = fixture(t, options).run(runOptions)
    assert.equal(o.status, 1, name)
    assert.match(o.stderr, message, name)
    assert.match(o.stderr, /will not make an ad-hoc one/, name)
    assert.equal(o.npm, null, `${name}: the build must not start`)
    assert.equal(o.called('security').length, 0, `${name}: no keychain may be touched`)
    assert.ok(o.wrapLog.length <= 1, `${name}: a store missing a value must not re-wrap forever`)
    assertNoSecretsPrinted(o)
  }
})

test('the .p12 is found beside the main checkout when this worktree has none', posixOnly, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'singz-dist-signed-wt-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  // The fixture repository must not see the caller's git environment (a hook or
  // `git rebase -x` exports GIT_DIR/GIT_INDEX_FILE) or its global config.
  writeFileSync(join(directory, 'empty-gitconfig'), '')
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'empty-gitconfig') }
  for (const key of Object.keys(gitEnv)) if (/^GIT_/.test(key) && !/^GIT_CONFIG_(NOSYSTEM|GLOBAL)$/.test(key)) delete gitEnv[key]
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', env: gitEnv })
    assert.equal(r.status, 0, r.stderr)
  }
  mkdirSync(join(directory, 'main'))
  git(join(directory, 'main'), 'init', '-q')
  git(join(directory, 'main'), 'commit', '-q', '--allow-empty', '-m', 'init')
  git(join(directory, 'main'), 'worktree', 'add', '-q', join(directory, 'wt'))
  mkdirSync(join(directory, 'main/.keys'))
  writeFileSync(join(directory, 'main/.keys/singz-mac-sign.p12'), 'fixture p12')
  // Reuse the fixture's stubs and state, but run the script from the linked worktree.
  const f = fixture(t, { p12: false })
  mkdirSync(join(directory, 'wt/scripts'), { recursive: true })
  copyFileSync(realScript, join(directory, 'wt/scripts/dist-mac-signed.sh'))
  mkdirSync(join(directory, 'wt/dist'))
  const result = spawnSync('bash', [join(directory, 'wt/scripts/dist-mac-signed.sh')], {
    cwd: directory, encoding: 'utf8', env: f.environment(f.secrets),
  })
  const o = f.outcome(result)
  assert.equal(o.status, 0, o.stderr)
  const imported = o.called('security').find((c) => c[1] === 'import')[2]
  assert.equal(realpathSync(imported), realpathSync(join(directory, 'main/.keys/singz-mac-sign.p12')))
})

test('the temporary keychain is deleted and the search list restored when the build fails', posixOnly, (t) => {
  const o = fixture(t).run({ env: { FIX_NPM_EXIT: '3' } })
  assert.equal(o.status, 3, 'the build failure must be the exit status')
  assert.match(o.stderr, /npm run dist failed/)
  assert.equal(o.called('codesign').length + o.called('spctl').length, 0, 'nothing may be verified after a failed build')
  assertCleanedUp(o)
  assertNoSecretsPrinted(o)
})

test('keychain setup failures are cleaned up too', posixOnly, (t) => {
  const importFails = fixture(t).run({ env: { FIX_IMPORT_FAIL: '1' } })
  assert.notEqual(importFails.status, 0)
  assert.equal(importFails.npm, null)
  assertCleanedUp(importFails)

  for (const [name, identity, message] of [
    ['an identity that is not Developer ID', 'Apple Distribution: Test Org (USJ7H3X44X)', /no 'Developer ID Application' identity/],
    ['a certificate of another team', 'Developer ID Application: Other Org (ZZZZZZZZZZ)', /belongs to team ZZZZZZZZZZ/],
  ]) {
    const o = fixture(t).run({ env: { FIX_IDENTITY: identity } })
    assert.equal(o.status, 1, name)
    assert.match(o.stderr, message, name)
    assert.equal(o.npm, null, `${name}: the build must not start`)
    assertCleanedUp(o)
  }
})

test('a termination signal during the build still restores the keychains', posixOnly, async (t) => {
  const f = fixture(t)
  const child = spawn('bash', [f.script], {
    cwd: f.directory, env: f.environment({ ...f.secrets, FIX_NPM_SLEEP: '1' }), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const closed = new Promise((done) => child.on('close', (code, signal) => done({ code, signal })))
  for (let waited = 0; !existsSync(join(f.state, 'started')); waited += 50) {
    assert.ok(waited < 10000, 'the build never started')
    await new Promise((r) => setTimeout(r, 50))
  }
  child.kill('SIGTERM')
  const { code } = await closed
  assert.equal(code, 143)
  const o = f.outcome({ status: code, stdout, stderr })
  assertCleanedUp(o)
  assert.equal(o.called('codesign').length, 0, 'an interrupted build must not be verified')
})

test('a failed verification check fails the command, whichever check it is', posixOnly, (t) => {
  const failures = [
    ['codesign --verify', { FIX_VERIFY_FAIL: '1' }, /codesign --verify --deep --strict/],
    ['stapler validate', { FIX_STAPLER_FAIL: '1' }, /stapler validate/],
    ['spctl says rejected', { FIX_SPCTL: 'dist/mac-arm64/SingZ.app: rejected\nsource=no usable signature' }, /did not report 'Notarized Developer ID'/],
    ['spctl says Developer ID but not notarized', { FIX_SPCTL: 'dist/mac-arm64/SingZ.app: accepted\nsource=Developer ID' }, /did not report 'Notarized Developer ID'/],
    ['an ad-hoc signature', { FIX_CODESIGN_INFO: 'Signature=adhoc\nflags=0x2(adhoc)' }, /signed by a Developer ID Application identity/],
    ['no hardened runtime', { FIX_CODESIGN_INFO: 'Authority=Developer ID Application: Test Org (USJ7H3X44X)\nflags=0x0(none)' }, /hardened runtime flag/],
  ]
  for (const [name, env, message] of failures) {
    const o = fixture(t).run({ env })
    assert.equal(o.status, 1, name)
    assert.match(o.stderr, message, name)
    assert.match(o.stderr, /do not hand this build to anyone/, name)
    assertCleanedUp(o)
    assertNoSecretsPrinted(o)
  }
})

test('only apps produced by this run are verified, and no app at all is a failure', posixOnly, (t) => {
  // npm "succeeds" but produces nothing; an older signed app is lying around.
  const stale = fixture(t)
  stale.stale('mac-arm64')
  const none = stale.run({ env: { FIX_NO_APP: '1' } })
  assert.equal(none.status, 1)
  assert.match(none.stderr, /produced no signed SingZ\.app/)
  assert.equal(none.called('codesign').length, 0, 'a stale app from an earlier run must never be the one that passes')
  assertCleanedUp(none)

  // Two architectures built earlier, one rebuilt now: only the new one is checked.
  const mixed = fixture(t)
  mixed.stale('mac-x64')
  const o = mixed.run()
  assert.equal(o.status, 0, o.stderr)
  const checked = o.called('codesign').filter((c) => c[1] === '--verify').map((c) => c.at(-1))
  assert.deepEqual(checked, [join('dist', 'mac-arm64', 'SingZ.app')])
})

test('the caller\'s umask, not the SOPS wrapper\'s, is what electron-builder runs under', posixOnly, (t) => {
  const o = fixture(t).run({ withSecrets: false, callerUmask: '022' })
  assert.equal(o.status, 0, o.stderr)
  assertUmaskRestored(o, 0o022)
  // ...and nothing else the wrapper exported for other lanes reaches the build.
  for (const name of ['SINGZ_APPLE_ID_PASSWORD_FILE', 'SINGZ_REVIEW_EMAIL', 'SINGZ_SIGNING_KEYCHAIN_PASSWORD_FILE', 'SINGZ_SIGNING_KEYCHAIN_PATH', 'SINGZ_MAC_SIGNED_UMASK'])
    assert.equal(name in o.npm.env, false, `${name} reached electron-builder`)
  // Not wrapped (credentials already present): the caller's umask is simply untouched.
  const direct = fixture(t).run({ callerUmask: '027' })
  assertUmaskRestored(direct, 0o027)
})

test('a second signal during cleanup cannot abort it half-way', posixOnly, async (t) => {
  const f = fixture(t)
  const o = await terminateTwice(f)
  assert.equal(o.status, 143)
  assertCleanedUp(o)
})

test('a relative TMPDIR cannot strand the keychain: the work directory is always absolute', posixOnly, (t) => {
  const f = fixture(t)
  const o = f.run({ env: { TMPDIR: 'relative-tmp' } })
  assert.equal(o.status, 0, o.stderr)
  assert.equal(o.keychainFiles.length, 1)
  assert.match(o.keychainFiles[0], /^\/tmp\/singz-signing\.[^/]+\/singz-signing\.keychain-db$/)
  assert.deepEqual(readdirSync(f.directory).filter((n) => n.startsWith('relative-tmp')), [])
  assertCleanedUp(o)
  // This run's own fallback directory under /tmp is gone too (not a scan of /tmp,
  // which other runs and stale directories share).
  assert.equal(existsSync(dirname(o.keychainFiles[0])), false, 'the work directory was left in /tmp')
})

test('static invariants: no CSC_LINK/CSC_KEY_PASSWORD assignment, no exec of npm, wired into package.json', () => {
  const text = readFileSync(realScript, 'utf8')
  assert.doesNotMatch(text, /CSC_LINK=|CSC_KEY_PASSWORD=/)
  assert.doesNotMatch(text, /^\s*exec\s+npm\b/m, 'npm must not be exec-ed: the cleanup and verification would never run')
  assert.match(text, /^trap cleanup EXIT$/m)
  assert.match(text, /spctl -a -t exec -vv/)
  const pkg = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['dist:mac:signed'], 'bash scripts/dist-mac-signed.sh')
})

// --- negative controls: the same assertions must reject a script without the
// protection they check ------------------------------------------------------
test('negative control: without the unset, CSC_LINK/CSC_KEY_PASSWORD reach electron-builder', posixOnly, (t) => {
  const f = fixture(t, { mutate: (s) => s.replace('unset CSC_LINK CSC_KEY_PASSWORD CSC_IDENTITY_AUTO_DISCOVERY CSC_INSTALLER_LINK CSC_INSTALLER_KEY_PASSWORD\n', '') })
  const o = f.run({ env: { CSC_LINK: '/ad/hoc/cert.p12', CSC_KEY_PASSWORD: 'caller-password' } })
  assert.throws(() => assertNoCscLinkOrPassword(o), /reached electron-builder/)
})

test('negative control: without the input check, a half-set notarization environment starts a build', posixOnly, (t) => {
  const f = fixture(t, { mutate: (s) => s.replace('[ -z "${APP_STORE_CONNECT_API_ISSUER_ID:-}" ]', 'false') })
  const o = f.run({ env: { SINGZ_MAC_SIGNED_INNER: '1', APP_STORE_CONNECT_API_ISSUER_ID: '' } })
  assert.throws(() => assertNotarizationAllOrNothing(o), /half-set notarization environment/)
})

test('negative control: without the trap, a failed build leaves the keychain and the search list behind', posixOnly, (t) => {
  const f = fixture(t, { mutate: (s) => s.replace(/^trap cleanup EXIT$/m, ':') })
  const o = f.run({ env: { FIX_NPM_EXIT: '3' } })
  assert.equal(o.leftoverTemp.length, 1, 'the leftover-directory check must see the abandoned work directory')
  assert.throws(() => assertCleanedUp(o), /search list was not restored|temporary keychain was not deleted|work directory/)
})

test('negative control: without the spctl notarization check, an un-notarized app is reported as a success', posixOnly, (t) => {
  const f = fixture(t, { mutate: (s) => s.replace("grep -q 'source=Notarized Developer ID'", "grep -q ''") })
  const o = f.run({ env: { FIX_SPCTL: 'dist/mac-arm64/SingZ.app: accepted\nsource=Developer ID' } })
  assert.throws(() => assertFailedBuildIsRefused(o), /reported as a success/)
})

test('negative control: without restoring the umask, electron-builder inherits the wrapper\'s 077', posixOnly, (t) => {
  const f = fixture(t, { mutate: (text) => text.replace('if [ -n "${SINGZ_MAC_SIGNED_UMASK:-}" ]; then umask "$SINGZ_MAC_SIGNED_UMASK"; fi\n', '') })
  const o = f.run({ withSecrets: false, callerUmask: '022' })
  assert.throws(() => assertUmaskRestored(o, 0o022), /ran under umask 0?077/)
})

test('negative control: if cleanup can be interrupted, a second signal leaves the work directory behind', posixOnly, async (t) => {
  // The original cleanup reset the signal traps to their defaults on entry.
  const f = fixture(t, { mutate: (text) => text.replace("trap - EXIT\n  trap '' INT TERM HUP QUIT", 'trap - EXIT INT TERM HUP') })
  const o = await terminateTwice(f)
  assert.throws(() => assertCleanedUp(o), /work directory was left behind|keychain/)
})
