// Electron 42 dropped its install script: `npm install` / `npm ci` no longer
// download the Electron binary. `require('electron')` and the `electron` CLI
// fetch it on first use, but electron-vite reads node_modules/electron/path.txt
// itself and throws "Electron uninstall" when it is missing (issue #156: a
// fresh clone could not `npm run dev`). So every npm script that starts the app
// through electron-vite first runs Electron's own installer, `install-electron`,
// which exits at once when the binary is already in place.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const root = join(__dirname, '../..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))

// Each && step as [command, first argument]. Every electron-vite command but
// `build` launches Electron: dev (also the default, `serve`) and preview.
const steps = (line) => line.split('&&').map((step) => step.trim().split(/\s+/))
const launches = ([command, sub]) => command === 'electron-vite' && sub !== 'build'

/** Names of the scripts that launch Electron through electron-vite. */
function launchers(scripts) {
  return Object.keys(scripts).filter((name) => steps(scripts[name]).some(launches))
}

/** Launchers that reach electron-vite without installing the binary first. */
function launchesWithoutBinary(scripts) {
  return launchers(scripts).filter((name) => {
    const chain = steps(scripts[name])
    return !chain.slice(0, chain.findIndex(launches)).some(([command]) => command === 'install-electron')
  })
}

test('the locked Electron ships the installer the scripts call', () => {
  const electron = lock.packages['node_modules/electron']
  assert.ok(electron, 'package-lock.json locks electron')
  assert.equal(electron.bin?.['install-electron'], 'install.js')
})

test('every script that launches Electron through electron-vite installs the binary first', () => {
  for (const name of ['dev', 'dev:box', 'preview']) assert.ok(launchers(pkg.scripts).includes(name), `${name} is found as a launcher`)
  assert.deepEqual(launchesWithoutBinary(pkg.scripts), [])
})

test('negative control: the pre-#156 scripts and a late install are rejected', () => {
  const before = {
    dev: 'node scripts/check-installed-deps.cjs && electron-vite dev',
    'dev:box': 'node scripts/check-installed-deps.cjs && electron-vite dev -- --box',
    preview: 'electron-vite preview',
    build: 'node scripts/check-installed-deps.cjs && node scripts/build-app.mjs',
  }
  assert.deepEqual(launchesWithoutBinary(before), ['dev', 'dev:box', 'preview'])
  assert.deepEqual(launchesWithoutBinary({ dev: 'electron-vite dev && install-electron' }), ['dev'])
  assert.deepEqual(launchesWithoutBinary({ serve: 'electron-vite' }), ['serve'])
  assert.deepEqual(launchesWithoutBinary({ bundle: 'electron-vite build' }), [])
})
