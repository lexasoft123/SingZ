const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const root = path.join(__dirname, '../..')
const tools = path.join(root, 'tools/box-image')
const manifestFile = 'singz-box-app.json'
const releaseBoard = 'orangepi5plus'
const posixOnly = { skip: process.platform === 'win32' ? 'Box image shell fixtures require POSIX' : false }

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-image-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000, ...options })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

function succeeds(result) {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function rejects(result, error) {
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, error)
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value))
}

function fixture(dir, version, arch = 'arm64') {
  const board = arch === 'arm64' ? releaseBoard : 'rehearsal-amd64'
  const archive = {
    name: `singz-box-app-${version}-${board}-${arch}.tar.zst`,
    format: 'oci-archive+zstd',
    sizeBytes: 3,
    sha256: createHash('sha256').update('oci').digest('hex'),
  }
  fs.writeFileSync(path.join(dir, archive.name), 'oci')
  return {
    version,
    arch,
    image: { name: `localhost/singz-box:${version}`, id: 'sha256:' + 'a'.repeat(64), sizeBytes: 500 },
    archive,
    levels: { hostLevel: 1, contractMin: 1, contractMax: 2, stateSchema: 1 },
    source: {
      commit: 'b'.repeat(40),
      debName: `SingZ-Box-${version}-linux-${arch}.deb`,
      debSha256: 'c'.repeat(64),
    },
    labels: {
      'io.singz.box.version': version,
      'io.singz.box.host-level': '1',
      'io.singz.box.contract-min': '1',
      'io.singz.box.contract-max': '2',
      'io.singz.box.state-schema': '1',
      'io.singz.box.deb-sha256': 'c'.repeat(64),
      'org.opencontainers.image.revision': 'b'.repeat(40),
      'org.opencontainers.image.created': '2026-12-17T00:00:00Z',
    },
  }
}

function generate(dir, facts, channel, board) {
  const factsFile = path.join(dir, 'image-facts.json')
  const manifest = path.join(dir, manifestFile)
  fs.rmSync(manifest, { force: true })
  writeJson(factsFile, facts)
  return run(process.execPath, [path.join(tools, 'manifest.cjs'), '--facts', factsFile, '--channel', channel,
    '--board', board, '--out', manifest])
}

test('produces the dev, stable and test manifests from matching facts and labels', t => {
  const dir = scratch(t)
  for (const [version, arch, channel, board] of [
    ['0.27.0', 'arm64', 'stable', releaseBoard],
    ['0.27.1-test1', 'arm64', 'test', releaseBoard],
    ['0.27.1-test1', 'amd64', 'dev', 'rehearsal-amd64'],
  ]) {
    const facts = fixture(dir, version, arch)
    succeeds(generate(dir, facts, channel, board))
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, manifestFile), 'utf8'))
    assert.deepEqual(manifest, {
      schema: 1, kind: 'app', version, channel, target: { arch, board }, image: facts.image,
      archive: facts.archive, requires: { hostLevel: 1 }, app: { contractMin: 1, contractMax: 2, stateSchema: 1 },
      source: facts.source, createdAt: manifest.createdAt,
    })
    assert.match(manifest.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    facts.labels['io.singz.box.deb-sha256'] = 'd'.repeat(64)
    rejects(generate(dir, facts, channel, board), /image-labels.*deb-sha256/)
    assert.equal(fs.existsSync(path.join(dir, manifestFile)), false)
  }
  rejects(generate(dir, fixture(dir, '0.27.1-test1'), 'stable', releaseBoard), /manifest-invalid: channel/)
  rejects(generate(dir, fixture(dir, '0.27.1', 'amd64'), 'stable', 'rehearsal-amd64'), /wrong-target: architecture/)
})

test('accepts the exact signed manifest data and rejects wrong target, comment, sizes and hash', t => {
  const dir = scratch(t)
  const facts = fixture(dir, '0.27.0')
  succeeds(generate(dir, facts, 'dev', releaseBoard))
  const manifestPath = path.join(dir, manifestFile)
  const manifest = JSON.parse(fs.readFileSync(manifestPath))
  const comment = 'singz-box-update schema=1 kind=app version=0.27.0'
  const verify = (board = releaseBoard, trusted = comment) => run(process.execPath, [
    path.join(tools, 'artifact.cjs'), 'verify', manifestPath, dir, board, trusted,
  ])
  assert.equal(succeeds(verify()).trim(), `${facts.archive.name} ${facts.image.name} ${facts.image.id}`)
  // Podman can account for the same layers differently after loading an OCI archive.
  const inspectPath = path.join(dir, 'loaded.json')
  const loaded = { Id: facts.image.id, Size: 450, Os: 'linux', Architecture: facts.arch, Config: { Labels: facts.labels } }
  writeJson(inspectPath, [loaded])
  const verifyLoaded = () => run(process.execPath, [
    path.join(tools, 'artifact.cjs'), 'loaded', manifestPath, inspectPath,
  ])
  succeeds(verifyLoaded())
  writeJson(inspectPath, [{ ...loaded, Id: 'sha256:' + 'd'.repeat(64) }])
  rejects(verifyLoaded(), /image-id/)
  rejects(verify('rehearsal-amd64'), /wrong-target/)
  rejects(verify(releaseBoard, comment + '-test1'), /signature-invalid: trusted comment/)
  fs.writeFileSync(path.join(dir, facts.archive.name), 'oci!')
  rejects(verify(), /archive-size/)
  fs.writeFileSync(path.join(dir, facts.archive.name), 'bad')
  rejects(verify(), /archive-hash/)
  manifest.image.sizeBytes = 4 * 1024 ** 3 + 1
  writeJson(manifestPath, manifest)
  rejects(verify(), /image-size/)
  manifest.image.sizeBytes = 4 * 1024 ** 3
  manifest.archive.sizeBytes = 2040109466
  writeJson(manifestPath, manifest)
  rejects(verify(), /archive-size/)
})


test('image facts inventory records the bundled model and GPU splitter sizes', t => {
  const dir = scratch(t)
  const facts = fixture(dir, '0.27.0')
  const inspectPath = path.join(dir, 'inspect.json')
  const levels = path.join(dir, 'levels.json')
  const bundledPath = path.join(dir, 'bundled.json')
  writeJson(inspectPath, [{
    Architecture: facts.arch, Id: facts.image.id, Size: facts.image.sizeBytes,
    Config: { Labels: facts.labels }, RootFS: { Layers: [] },
  }])
  writeJson(levels, facts.levels)
  const measure = () => run(process.execPath, [
    path.join(tools, 'artifact.cjs'), 'facts', inspectPath, path.join(dir, facts.archive.name),
    facts.source.debName, facts.version, facts.source.commit, facts.source.debSha256, levels, bundledPath,
  ])
  const bundled = { pitchModelBytes: 10, gpuSplitterPackBytes: 200 }
  writeJson(bundledPath, bundled)
  assert.deepEqual(JSON.parse(succeeds(measure())).bundled, bundled)
  writeJson(bundledPath, { ...bundled, pitchModelBytes: 0 })
  rejects(measure(), /image-inventory: invalid bundled asset sizes/)
})

test('normalizes Debian test versions and rejects alternate forms and inconsistent release inputs', posixOnly, t => {
  const dir = scratch(t)
  const normalize = value => run('bash', ['-ec', 'source "$1"; app_version_from_deb "$2"',
    'box-image-test', path.join(tools, 'image-common.sh'), value])
  assert.equal(succeeds(normalize('0.27.0')).trim(), '0.27.0')
  assert.equal(succeeds(normalize('0.27.0~test1')).trim(), '0.27.0-test1')
  for (const value of ['0.27.0~rc1', '0.27.0-test1', '0.27.0~test01']) {
    rejects(normalize(value), /Invalid Debian Version/)
  }
  fs.writeFileSync(path.join(dir, 'dpkg-deb'), `#!/bin/bash
case "$3" in
  Package) echo singz-box ;;
  Architecture) echo arm64 ;;
  Version) echo "$DEBIAN_VERSION" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  const sourceCommit = run('git', ['rev-parse', 'HEAD'], { cwd: root })
  const commit = sourceCommit.status === 0 ? sourceCommit.stdout.trim() : 'a'.repeat(40)
  const build = (file, debianVersion, tag) => {
    fs.writeFileSync(path.join(dir, file), 'installer fixture')
    return run('bash', [path.join(tools, 'build.sh'), '--deb', path.join(dir, file), '--out', dir, '--version-check'], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BOX_USER: 'boxtest', BOX_UID: '1000',
        GITHUB_REF: `refs/tags/v${tag}`, DEBIAN_VERSION: debianVersion,
        SOURCE_COMMIT: commit, SOURCE_DATE_EPOCH: '1' },
    })
  }
  rejects(build('SingZ-Box-0.27.0-test2-linux-arm64.deb', '0.27.0~test1', '0.27.0-test1'), /Expected installer named/)
  rejects(build('SingZ-Box-0.27.0-test1-linux-arm64.deb', '0.27.0~test1', '0.27.0-test2'), /Release tag and Box .deb version differ/)
  rejects(build('SingZ-Box-0.27.0-test9999-linux-arm64.deb', '0.27.0~test9999', '0.27.0-test9999'),
    /App package.json and Box .deb version differ/)
})

test('collects each inventory through container stdin and refuses empty outputs', posixOnly, t => {
  const dir = scratch(t)
  const script = `
podman() {
    [[ " $* " == *" --interactive "* ]] || return 41
    [[ -n $(cat) ]] || return 42
    if [[ $* == *" -- files" && $EMPTY_FILES == 1 ]]; then return 0; fi
    printf '%s\n' "$*"
}
source "$1"
record_image_inventory "$2" sha256:fixture 1000 "$3/packages" "$3/hashes" "$3/files"
`
  const collect = empty => run('bash', ['-ec', script, 'inventory-fixture',
    path.join(tools, 'image-common.sh'), path.join(tools, 'inventory.sh'), dir],
  { env: { ...process.env, EMPTY_FILES: empty } })
  succeeds(collect('0'))
  assert.match(fs.readFileSync(path.join(dir, 'packages'), 'utf8'), /--interactive .* -s -- inventory 1000/)
  assert.match(fs.readFileSync(path.join(dir, 'hashes'), 'utf8'), /--user 0:0 .* -s -- hashes/)
  assert.match(fs.readFileSync(path.join(dir, 'files'), 'utf8'), /--user 0:0 .* -s -- files/)
  rejects(collect('1'), /image-inventory: a required inventory is empty/)
})

test('classifies kept, deliberately dropped, and open inventory differences', posixOnly, t => {
  const dir = scratch(t)
  const oldPackages = path.join(dir, 'old-packages')
  const oldFiles = path.join(dir, 'old-files')
  fs.writeFileSync(oldPackages, 'bash\t1\nsingz\t1\nunknown\t1\n')
  fs.writeFileSync(oldFiles, '/etc/alternatives/singz\n/etc/apt/sources.list.d/debian.sources\n/opt/SingZ/singz\n/usr/local/bin/keep\n/usr/local/bin/unknown\n')
  writeJson(path.join(dir, 'image-facts.json'), { version: '0.27.0' })
  fs.writeFileSync(path.join(dir, 'singz-box-app-0.27.0-packages.txt'), 'bash\t2\n')
  fs.writeFileSync(path.join(dir, 'files.txt'), '/etc/apt/sources.list\n/usr/local/bin/keep\n')
  const args = [path.join(tools, 'compare-inventory.sh'), oldPackages, oldFiles, dir]
  const rows = succeeds(run('bash', args)).trimEnd().split('\n').slice(1)
  assert.deepEqual(rows.map(row => row.trimEnd()), [
    'kept\tpackage\tbash\t1\t2',
    'dropped on purpose\tpackage\tsingz\t1',
    'open\tpackage\tunknown\t1',
    'dropped on purpose\tfile\t/etc/alternatives/singz',
    'dropped on purpose\tfile\t/etc/apt/sources.list.d/debian.sources',
    'dropped on purpose\tfile\t/opt/SingZ/singz',
    'kept\tfile\t/usr/local/bin/keep',
    'open\tfile\t/usr/local/bin/unknown',
  ])
  fs.writeFileSync(path.join(dir, 'files.txt'), '')
  rejects(run('bash', args), /New image file inventory is empty/)
})

test('committed production keys are unmodified Ed25519 minisign keys named by their key ID', () => {
  const directory = path.join(root, 'tools/box-image/keys')
  const names = fs.readdirSync(directory).filter(name => name !== 'README.md')
  assert.ok(names.length > 0)
  for (const name of names) {
    const lines = fs.readFileSync(path.join(directory, name), 'utf8').replace(/\r\n/g, '\n').split('\n')
    assert.equal(lines.length, 3, `${name} must hold a comment line and a key line`)
    assert.match(lines[0], /^untrusted comment: /)
    assert.equal(lines[2], '')
    const key = Buffer.from(lines[1], 'base64')
    assert.equal(key.toString('base64'), lines[1], `${name} has characters that are not base64`)
    assert.equal(key.length, 42)
    assert.equal(key.subarray(0, 2).toString(), 'Ed')
    const id = Buffer.from(key.subarray(2, 10)).reverse().toString('hex').toUpperCase()
    assert.equal(name, `${id}.pub`)
  }
})

const workflow = fs.readFileSync(path.join(root, '.github/workflows/linux.yml'), 'utf8').replace(/\r\n/g, '\n')
const publish = workflow.split(/^  box-image-publish:\n/m)[1]
const imageJob = workflow.split(/^  box-image:\n/m)[1].split(/^  box-image-publish:\n/m)[0]

function stepScript(job, name) {
  const index = job.indexOf(`      - name: ${name}\n`)
  assert.notEqual(index, -1, `missing workflow step ${name}`)
  const step = job.slice(index).split(/\n      - /)[0]
  const body = step.split('\n        run: |\n')[1]
  assert.ok(body, 'workflow skipped the shell step')
  return body.replace(/^ {10}/gm, '')
}

test('tag builds require both Box account variables and PR builds fill only missing values', posixOnly, t => {
  const dir = scratch(t)
  const target = path.join(dir, 'env')
  const script = stepScript(imageJob, 'Select Box image account')
  const select = (ref, user, uid) => {
    fs.rmSync(target, { force: true })
    return run('bash', ['-e', '-c', script], {
      env: { ...process.env, GITHUB_REF: ref, BOX_USER: user, BOX_UID: uid, GITHUB_ENV: target },
    })
  }
  rejects(select('refs/tags/v0.27.0', '', '1000'), /BOX_IMAGE_USER is required on version tags/)
  rejects(select('refs/tags/v0.27.0', 'boxfixture', ''), /BOX_IMAGE_UID is required on version tags/)
  assert.equal(fs.existsSync(target), false)
  assert.match(succeeds(select('refs/pull/29/merge', '', '')), /CI test Box image/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'BOX_USER=boxtest\nBOX_UID=1000\n')
  succeeds(select('refs/pull/29/merge', 'boxfixture', ''))
  assert.equal(fs.readFileSync(target, 'utf8'), 'BOX_USER=boxfixture\nBOX_UID=1000\n')
  succeeds(select('refs/pull/29/merge', '', '1150'))
  assert.equal(fs.readFileSync(target, 'utf8'), 'BOX_USER=boxtest\nBOX_UID=1150\n')
  assert.doesNotMatch(succeeds(select('refs/tags/v0.27.0', 'boxfixture', '1150')), /CI test Box image/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'BOX_USER=boxfixture\nBOX_UID=1150\n')
})

test('publish binds the loaded image configuration to the release account and uid', posixOnly, t => {
  const dir = scratch(t)
  const bin = path.join(dir, 'bin')
  const artifact = path.join(dir, 'artifact')
  const release = path.join(dir, 'release')
  fs.mkdirSync(bin)
  fs.mkdirSync(artifact)
  fs.mkdirSync(path.join(dir, 'tools'))
  fs.symlinkSync(tools, path.join(dir, 'tools/box-image'))
  const facts = fixture(artifact, '0.27.0')
  succeeds(generate(artifact, facts, 'dev', releaseBoard))
  fs.writeFileSync(path.join(artifact, 'dev-key.pub'), 'public key fixture')
  fs.writeFileSync(path.join(artifact, 'singz-box-app.json.minisig'), 'signature fixture')
  fs.writeFileSync(path.join(artifact, 'singz-box-app-0.27.0-packages.txt'), 'package fixture')
  const inspectPath = path.join(dir, 'podman.json')
  // Facts are unsigned. The publish check must use the image that actually loaded.
  const image = {
    Id: facts.image.id, Os: 'linux', Architecture: facts.arch, RootFS: { Layers: ['a', 'b'] },
    Config: { User: 'boxfixture', WorkingDir: '/home/boxfixture', Labels: facts.labels,
      Env: ['HOME=/home/boxfixture', 'XDG_RUNTIME_DIR=/run/user/1150', 'XDG_CACHE_HOME=/data/cache/singz'],
      Entrypoint: ['/usr/bin/tini', '--', '/opt/singz-box/singz-box'],
      Cmd: ['--ozone-platform=wayland', '--use-gl=angle', '--use-angle=gles'] },
  }
  writeJson(inspectPath, [image])
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/bash\n' + body, { mode: 0o755 })
  stub('minisign', 'echo "singz-box-update schema=1 kind=app version=0.27.0"\n')
  stub('zstd', 'cat "${!#}"\n')
  stub('podman', `case "$1" in
    load) cat >/dev/null; echo 'Loaded image: localhost/singz-box:0.27.0' ;;
    image) cat "$INSPECT_PATH" ;;
    *) exit 2 ;;
  esac
`)
  stub('jq', `node -e 'const f=require(process.argv[2]); console.log(process.argv[1] === ".version" ? f.version : f.source.commit)' "$2" "$3"
`)
  const prepare = (user, uid) => run('bash', ['-eo', 'pipefail', '-c', stepScript(publish, 'Verify the build and prepare release assets')], {
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INSPECT_PATH: inspectPath,
      ARTIFACT_DIR: artifact, RELEASE_DIR: release, BOX_USER: user, BOX_UID: uid,
      GITHUB_REF: 'refs/tags/v0.27.0', GITHUB_SHA: facts.source.commit },
  })
  rejects(prepare('otheruser', '1150'), /image-config: wrong user or home/)
  rejects(prepare('boxfixture', '1000'), /image-config: wrong environment/)
  assert.equal(fs.existsSync(release), false)
  assert.match(succeeds(prepare('boxfixture', '1150')), /Verified localhost/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(release, manifestFile))).channel, 'stable')
})

test('the Containerfile only allows a missing levels file with the explicit rehearsal argument', posixOnly, t => {
  const dir = scratch(t)
  const expected = path.join(dir, 'expected.json')
  const installed = path.join(dir, 'installed.json')
  const containerfile = fs.readFileSync(path.join(tools, 'Containerfile'), 'utf8')
  assert.match(containerfile, /^ARG ALLOW_MISSING_LEVELS=0$/m)
  const section = containerfile.match(/^    levels=.*?^    install -d /ms)?.[0]
  assert.ok(section)
  const check = section.slice(0, section.lastIndexOf('    install -d '))
    .replace(/ \\\n/g, '\n')
    .replace('/opt/singz-box/resources/box-audio/box-levels.json', '"$1"')
    .replace('/tmp/box-levels.json', '$2')
  const compare = allow => run('bash', ['-ec', check, 'levels-fixture', installed, expected], {
    env: { ...process.env, ALLOW_MISSING_LEVELS: allow },
  })
  fs.writeFileSync(expected, '{"hostLevel":1}\n')
  rejects(compare('0'), /Box installer lacks box-levels.json/)
  succeeds(compare('1'))
  fs.writeFileSync(installed, '{"hostLevel":2}\n')
  assert.equal(compare('1').status, 1)
  fs.copyFileSync(expected, installed)
  succeeds(compare('0'))
  rejects(run('bash', [path.join(tools, 'build.sh'), '--allow-missing-levels'], {
    env: { ...process.env, CI: 'true' },
  }), /for local rehearsals/)
  assert.doesNotMatch(imageJob, /ALLOW_MISSING_LEVELS|--allow-missing-levels/)
})

test('production credentials are scoped to signing and removed from child environments', posixOnly, t => {
  const secretSteps = publish.split(/^      - name: /m).filter(step => step.includes('secrets.'))
  assert.equal(secretSteps.length, 1)
  assert.match(secretSteps[0], /^Sign release manifest\n/)
  assert.match(secretSteps[0], /^        run: tools\/box-image\/sign-release\.sh .*$/m)
  assert.ok(publish.indexOf('Verify the build and prepare release assets') < publish.indexOf('Sign release manifest'))
  assert.ok(publish.indexOf('Sign release manifest') < publish.indexOf('Verify the release signature'))
  const dir = scratch(t)
  const recorded = path.join(dir, 'recorded-key')
  fs.writeFileSync(path.join(dir, 'minisign'), `#!/bin/bash
set -eu
[[ -z "${'$'}{BOX_UPDATE_SIGNING_KEY+set}${'$'}{BOX_UPDATE_SIGNING_PASSWORD+set}" ]] || exit 21
[[ $1 == -S && $2 == -s && $(cat "$3") == fixture-key ]] || exit 22
[[ $(cat) == fixture-password ]] || exit 23
printf '%s\n' "$3" > "$RECORDED_KEY"
`, { mode: 0o755 })
  succeeds(run('bash', [path.join(tools, 'sign-release.sh'), path.join(dir, manifestFile), '0.27.0'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RECORDED_KEY: recorded,
      BOX_UPDATE_SIGNING_KEY: 'fixture-key', BOX_UPDATE_SIGNING_PASSWORD: 'fixture-password' },
  }))
  const key = fs.readFileSync(recorded, 'utf8').trim()
  assert.equal(fs.existsSync(key), false)
})

test('publish job requires a tag push, opt-in and protected environment and checks committed keys', posixOnly, t => {
  assert.match(publish, /^    if: \$\{\{ github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\) && vars\.BOX_UPDATE_PUBLISH == '1' \}\}$/m)
  assert.match(publish, /^    environment: box-release$/m)
  assert.match(publish, /^    needs: box-image$/m)
  assert.match(publish, /^    permissions:\n      contents: write$/m)
  assert.doesNotMatch(publish, /\bgh release (?:create|upload[^\n]*--clobber)/)
  const build = workflow.split(/^  box-image:\n/m)[1].split(/^  box-image-publish:\n/m)[0]
  assert.match(build, /^    permissions:\n      contents: read$/m)
  assert.match(build, /name: SingZ-Box-image-arm64/)
  assert.match(build, /minisign -G -W .*\/dev-key\.pub/)
  assert.match(build, /verify\.sh .* --load/)
  assert.doesNotMatch(build, /secrets\.|gh release/)
  const dir = scratch(t)
  const keysDir = path.join(dir, 'tools/box-image/keys')
  fs.mkdirSync(keysDir, { recursive: true })
  const checkKeys = () => run('bash', ['-e', '-c', stepScript(publish, 'Require production public keys')], { cwd: dir })
  fs.writeFileSync(path.join(keysDir, 'README.md'), 'public keys go here\n')
  rejects(checkKeys(), /No production Box update public keys/)
  fs.writeFileSync(path.join(keysDir, 'DEADBEEF01234567.pub'), 'presence fixture only\n')
  succeeds(checkKeys())
})

test('publishes the manifest last and stops on a prior upload failure', posixOnly, t => {
  const dir = scratch(t)
  const script = stepScript(publish, 'Wait for the release and upload Box assets')
  fs.writeFileSync(path.join(dir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/bash
if [[ $2 == view ]]; then
    echo false
    exit 0
fi
printf '%s\n' "${'$'}{4##*/}" >> "$UPLOADS"
if [[ ${'$'}{4##*/} == "$FAIL_ASSET" ]]; then exit 23; fi
`, { mode: 0o755 })
  const log = path.join(dir, 'uploads')
  const upload = fail => run('bash', ['-eo', 'pipefail', '-c', script], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELEASE_DIR: dir,
      GITHUB_REF: 'refs/tags/v0.27.0-test1', UPLOADS: log, FAIL_ASSET: fail },
  })
  const assets = [
    'singz-box-app-0.27.0-test1-orangepi5plus-arm64.tar.zst',
    'singz-box-app-0.27.0-test1-packages.txt',
    'singz-box-app.json.minisig',
    'singz-box-app.json',
  ]
  succeeds(upload(''))
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), assets)
  fs.unlinkSync(log)
  assert.equal(upload(assets[2]).status, 23)
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), assets.slice(0, 3))
})
