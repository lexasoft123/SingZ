const fs = require('node:fs')
const path = require('node:path')
// An optional root lets tests/unit/release-highlights.test.ts run this against fixtures.
const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..')
const data = JSON.parse(fs.readFileSync(path.join(root, 'src/shared/release-content.json'), 'utf8'))
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const assert = (condition, message) => { if (!condition) throw new Error(`release-highlights: ${message}`) }
const SEMVER = /^\d+\.\d+\.\d+$/
const compare = (a, b) => { const l = a.split('.').map(Number), r = b.split('.').map(Number); return l[0] - r[0] || l[1] - r[1] || l[2] - r[2] }
assert(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version), `package.json version must be major.minor.patch with an optional -suffix: ${version}`)
const base = version.replace(/-.*$/, '')
assert(SEMVER.test(data.version), 'content version must be major.minor.patch')
if (version === base) {
  assert(data.version === version, 'content version must match package.json')
} else {
  // A hyphenated test build (v0.27.0-test1) is never announced in the app: the desktop's
  // validReleaseVersion rejects the suffix, and phones bundle the content's own version.
  // It carries the last released highlights, which must not be newer than the build itself.
  assert(compare(data.version, base) <= 0, `content version ${data.version} is newer than ${version}`)
}
assert(Array.isArray(data.releases) && data.releases.length > 0, 'releases must be nonempty')
assert(data.releases.some(release => release.version === data.version), 'current version needs highlights')
const versions = new Set()
for (const release of data.releases) {
  assert(/^\d+\.\d+\.\d+$/.test(release.version) && !versions.has(release.version), 'release versions must be valid and unique')
  versions.add(release.version)
  assert(Array.isArray(release.highlights) && release.highlights.length > 0, 'release needs highlights')
  const ids = new Set()
  for (const item of release.highlights) {
    assert(typeof item.id === 'string' && item.id.length && !ids.has(item.id), 'highlight ids must be unique and nonempty')
    ids.add(item.id)
    assert(['news','export','mic','controls'].includes(item.icon), `unknown icon: ${item.icon}`)
    assert(Array.isArray(item.platforms) && item.platforms.length > 0 && new Set(item.platforms).size === item.platforms.length && item.platforms.every(p => ['desktop','ios','android'].includes(p)), `invalid platforms: ${item.id}`)
    for (const locale of ['en','ru','zh-CN','hi','ja','ko','th','id','vi','fil','ms','zh-TW','tr','es-419','pt-BR']) {
      for (const field of ['title','description']) {
        const value = item.text?.[locale]?.[field]
        assert(typeof value === 'string' && value.trim().length > 0, `missing ${locale}.${field}: ${item.id}`)
        assert(value.length <= (field === 'title' ? 100 : 600), `copy too long: ${item.id}.${locale}.${field}`)
      }
    }
  }
}
console.log(`Release highlights valid for v${version}`)
