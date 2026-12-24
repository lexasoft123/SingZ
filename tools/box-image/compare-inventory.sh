#!/usr/bin/env bash
set -euo pipefail

if (($# != 3)); then
    echo "usage: $0 <box-packages.txt> <box-files.txt> <new-image-facts-dir>" >&2
    exit 1
fi

node - "$@" <<'NODE'
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const [oldPackages, oldFiles, dir] = process.argv.slice(2)
const { version } = JSON.parse(readFileSync(join(dir, 'image-facts.json'), 'utf8'))
const lines = file => readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean)
const packages = file => {
  const result = new Map()
  for (const line of lines(file)) {
    const [name, version, ...extra] = line.split(/\s+/)
    if (!name || !version || extra.length || result.has(name)) throw new Error('Invalid dpkg-query -W inventory')
    result.set(name, version)
  }
  if (result.size === 0) throw new Error('Empty dpkg-query -W inventory')
  return result
}
const desktop = /^\/opt\/SingZ(\/|$)|^\/(?:usr\/bin|etc\/alternatives)\/singz$|^\/usr\/share\/applications\/singz\.desktop$|^\/usr\/share\/icons\/.*\/singz\.(png|svg|xpm)$/
const replacements = new Map([
  ['/etc/apt/sources.list.d/debian.sources', '/etc/apt/sources.list'],
  ['/usr/local/share/singz-runtime-packages.txt', '/usr/local/share/singz-box-image/packages.txt'],
])
const before = packages(oldPackages)
const after = packages(join(dir, `singz-box-app-${version}-packages.txt`))
const newFiles = new Set(lines(join(dir, 'files.txt')))
if (newFiles.size === 0) throw new Error('New image file inventory is empty')
console.log('Classification\tInventory\tName\tBox version\tNew version')
for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
  const status = before.has(name) && after.has(name)
    ? 'kept'
    : before.has(name) && /^singz(?::[a-z0-9-]+)?$/.test(name) ? 'dropped on purpose' : 'open'
  console.log([status, 'package', name, before.get(name) || '', after.get(name) || ''].join('\t'))
}
for (const path of lines(oldFiles).sort()) {
  if (!path.startsWith('/') || path.includes('\t')) throw new Error('Expected absolute inventory paths without tabs')
  const dropped = desktop.test(path) || newFiles.has(replacements.get(path))
  const status = newFiles.has(path) ? 'kept' : dropped ? 'dropped on purpose' : 'open'
  console.log([status, 'file', path].join('\t'))
}
NODE
