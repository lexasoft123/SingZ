const { createHash } = require('node:crypto')
const { createReadStream, readFileSync, statSync } = require('node:fs')
const { basename } = require('node:path')

const limits = { manifest: 16 * 1024, signature: 1024, archive: 2040109465, image: 4 * 1024 ** 3 }
const versionPattern = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-test[1-9][0-9]{0,3})?$/
const hashPattern = /^[0-9a-f]{64}$/
const boards = { arm64: 'orangepi5plus', amd64: 'rehearsal-amd64' }
const labelPrefix = 'io.singz.box.'
const format = 'oci-archive+zstd'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function string(value, pattern) {
  return typeof value === 'string' && pattern.test(value)
}

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function timestamp(value) {
  return string(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.replace('Z', '.000Z')
}

function readJson(file, max = Infinity) {
  const stat = statSync(file)
  check(stat.isFile() && stat.size > 0 && stat.size <= max, 'manifest-invalid: JSON size')
  const bytes = readFileSync(file)
  // Preserve a BOM for JSON.parse to reject. Invalid UTF-8 is an error.
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
}

function channelForVersion(version) {
  check(string(version, versionPattern), 'manifest-invalid: version')
  return version.includes('-test') ? 'test' : 'stable'
}

function trustedComment(version) {
  return `singz-box-update schema=1 kind=app version=${version}`
}

function validateManifest(manifest, board, comment) {
  check(object(manifest) && manifest.schema === 1 && manifest.kind === 'app', 'manifest-invalid: schema or kind')
  const { version, channel, target, image, archive, requires, app, source, createdAt } = manifest
  const releaseChannel = channelForVersion(version)
  if (comment !== undefined) check(comment === trustedComment(version), 'signature-invalid: trusted comment')
  check(channel === 'dev' || channel === releaseChannel, 'manifest-invalid: channel')
  check(object(target) && string(target.board, /^[a-z0-9-]{1,32}$/), 'manifest-invalid: target')
  check(!board || board === target.board, 'wrong-target: board')
  check(target.arch === 'arm64' || (target.arch === 'amd64' && channel === 'dev'), 'wrong-target: architecture')
  check(channel === 'dev' || target.board === boards.arm64, 'wrong-target: release board')
  check(object(image) && image.name === `localhost/singz-box:${version}` &&
    string(image.id, /^sha256:[0-9a-f]{64}$/), 'manifest-invalid: image')
  check(integer(image.sizeBytes, 1, limits.image), 'image-size: manifest image size')
  check(object(archive) && archive.name === `singz-box-app-${version}-${boards[target.arch]}-${target.arch}.tar.zst` &&
    archive.format === format && string(archive.sha256, hashPattern), 'manifest-invalid: archive')
  check(integer(archive.sizeBytes, 1, limits.archive), 'archive-size: manifest archive size')
  check(object(requires) && integer(requires.hostLevel, 1, 9999), 'manifest-invalid: host level')
  check(object(app) && integer(app.contractMin, 1, 9999) && integer(app.contractMax, app.contractMin) &&
    integer(app.stateSchema, 1, 9999), 'manifest-invalid: app levels')
  check(object(source) && string(source.commit, /^[0-9a-f]{40}$/) && string(source.debSha256, hashPattern) &&
    typeof source.debName === 'string' && source.debName.length <= 128, 'manifest-invalid: source')
  if (channel === 'dev') {
    // Fault fixtures keep the installer provenance of their original image.
    const debVersion = source.debName.slice('SingZ-Box-'.length, -`-linux-${target.arch}.deb`.length)
    check(string(debVersion, versionPattern) && source.debName === `SingZ-Box-${debVersion}-linux-${target.arch}.deb`,
      'manifest-invalid: source Debian package')
  } else {
    check(source.debName === `SingZ-Box-${version}-linux-${target.arch}.deb`, 'manifest-invalid: source Debian package')
  }
  check(timestamp(createdAt), 'manifest-invalid: creation time')
  return manifest
}

function validateLabels(manifest, labels) {
  const expected = {
    [labelPrefix + 'version']: manifest.version,
    [labelPrefix + 'host-level']: String(manifest.requires.hostLevel),
    [labelPrefix + 'contract-min']: String(manifest.app.contractMin),
    [labelPrefix + 'contract-max']: String(manifest.app.contractMax),
    [labelPrefix + 'state-schema']: String(manifest.app.stateSchema),
    [labelPrefix + 'deb-sha256']: manifest.source.debSha256,
    'org.opencontainers.image.revision': manifest.source.commit,
  }
  check(object(labels), 'image-labels: labels are absent')
  for (const [label, value] of Object.entries(expected)) {
    check(labels[label] === value, `image-labels: ${label} differs from source facts`)
  }
  check(timestamp(labels['org.opencontainers.image.created']), 'image-labels: invalid source timestamp')
}

function inspect(file) {
  const images = readJson(file)
  check(Array.isArray(images) && images.length === 1 && object(images[0]?.Config), 'image-config: expected one Podman image')
  return images[0]
}

function imageId(raw) {
  return 'sha256:' + raw.replace(/^sha256:/, '')
}

function checkConfig(image, arch, user, uid) {
  const { Config: config } = image
  check(image.Os === 'linux' && image.Architecture === arch, 'image-config: wrong platform')
  check(config.User === user && config.WorkingDir === `/home/${user}`, 'image-config: wrong user or home')
  check(JSON.stringify(config.Entrypoint) === JSON.stringify(['/usr/bin/tini', '--', '/opt/singz-box/singz-box']),
    'image-config: wrong entrypoint')
  check(JSON.stringify(config.Cmd) === JSON.stringify(['--ozone-platform=wayland', '--use-gl=angle', '--use-angle=gles']),
    'image-config: wrong arguments')
  for (const entry of [`HOME=/home/${user}`, `XDG_RUNTIME_DIR=/run/user/${uid}`, 'XDG_CACHE_HOME=/data/cache/singz']) {
    check(config.Env.includes(entry), 'image-config: wrong environment')
  }
  check(image.RootFS.Layers.length === 2, 'image-config: expected one base layer and one payload layer')
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function artifactFacts(image, archive, source, version, levels) {
  const { Architecture: arch, Config: config } = image
  const facts = {
    version,
    arch,
    image: { name: `localhost/singz-box:${version}`, id: imageId(image.Id), sizeBytes: image.Size },
    archive: { name: basename(archive), format, sizeBytes: statSync(archive).size, sha256: await sha256(archive) },
    levels,
    source,
    labels: config.Labels,
    config: {
      entrypoint: config.Entrypoint,
      cmd: config.Cmd,
      user: config.User,
      env: config.Env,
      workdir: config.WorkingDir,
      layers: image.RootFS.Layers,
    },
  }
  manifestFromFacts(facts, 'dev', boards[arch])
  return facts
}

function manifestFromFacts(facts, channel, board) {
  const { version, arch, image, archive, levels, source, labels } = facts
  const { hostLevel, contractMin, contractMax, stateSchema } = levels
  const manifest = validateManifest({
    schema: 1,
    kind: 'app',
    version,
    channel,
    target: { arch, board },
    image,
    archive,
    requires: { hostLevel },
    app: { contractMin, contractMax, stateSchema },
    source,
    createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  })
  validateLabels(manifest, labels)
  return manifest
}

async function main([command, ...args]) {
  switch (command) {
    case 'config': {
      const [file, arch, user, uid] = args
      checkConfig(inspect(file), arch, user, uid)
      break
    }
    case 'facts': {
      const [file, archive, debName, version, commit, debSha256, levelsFile, bundledFile] = args
      const facts = await artifactFacts(inspect(file), archive, { commit, debName, debSha256 }, version, readJson(levelsFile))
      const bundled = readJson(bundledFile)
      check(integer(bundled.pitchModelBytes, 1, facts.image.sizeBytes) &&
        integer(bundled.gpuSplitterPackBytes, 1, facts.image.sizeBytes), 'image-inventory: invalid bundled asset sizes')
      console.log(JSON.stringify({ ...facts, bundled }, null, 2))
      break
    }
    case 'fault-facts': {
      const [baseFile, file, archive, version] = args
      const base = inspect(baseFile)
      const labels = base.Config.Labels
      const source = {
        commit: labels['org.opencontainers.image.revision'],
        debName: `SingZ-Box-${labels[labelPrefix + 'version']}-linux-${base.Architecture}.deb`,
        debSha256: labels[labelPrefix + 'deb-sha256'],
      }
      const levels = {
        hostLevel: Number(labels[labelPrefix + 'host-level']),
        contractMin: Number(labels[labelPrefix + 'contract-min']),
        contractMax: Number(labels[labelPrefix + 'contract-max']),
        stateSchema: Number(labels[labelPrefix + 'state-schema']),
      }
      const facts = await artifactFacts(inspect(file), archive, source, version, levels)
      console.log(JSON.stringify(facts, null, 2))
      break
    }
    case 'verify': {
      const [manifestFile, dir, board, comment] = args
      const manifest = validateManifest(readJson(manifestFile, limits.manifest), board, comment)
      const file = `${dir}/${manifest.archive.name}`
      check(statSync(file).isFile() && statSync(file).size === manifest.archive.sizeBytes, 'archive-size: file size differs')
      check(await sha256(file) === manifest.archive.sha256, 'archive-hash: SHA-256 differs')
      console.log(manifest.archive.name, manifest.image.name, manifest.image.id)
      break
    }
    case 'loaded': {
      const [manifestFile, imageFile, user, uid] = args
      const manifest = readJson(manifestFile, limits.manifest)
      const image = inspect(imageFile)
      check(imageId(image.Id) === manifest.image.id, 'image-id: loaded image differs')
      check(image.Os === 'linux' && image.Architecture === manifest.target.arch, 'wrong-target: loaded image platform')
      validateLabels(manifest, image.Config.Labels)
      if (user) checkConfig(image, manifest.target.arch, user, uid)
      break
    }
    default:
      throw new Error('Unknown artifact command')
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { limits, readJson, manifestFromFacts }
