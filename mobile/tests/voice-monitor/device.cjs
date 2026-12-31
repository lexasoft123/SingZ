/*
 * The few devicectl calls the voice-monitor device driver needs that the
 * player-session device layer (player-session/ios-device.cjs) does not make:
 * the lock state, which apps are installed, a launch that carries arguments,
 * and the pid of THIS bundle's process. Seeding, the Metro attach, background
 * and foreground are that layer's, used as they are.
 *
 * Why a launch of its own: the Debug build finds Metro through
 * `RCT_jsLocation`, and this run's Metro is on its own port (8081-8083 belong to
 * other sessions), so the launch must carry `-RCT_jsLocation host:port`; the
 * shared layer's `launchApp` takes only a bundle id.
 *
 * Required BY the driver, not a driver: it arms nothing.
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

/** devicectl speaks JSON only through a file; keep it on failure too (it carries the diagnosis). */
function devicectl(args, timeoutMs = 180000) {
  const out = path.join(os.tmpdir(), `vm-devicectl-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  try {
    // the global option goes BEFORE the subcommand: after a `--` it would be read as an app argument
    execFileSync('xcrun', ['devicectl', '--json-output', out, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    let detail = String(error.stderr || error.message || error).trim()
    if (fs.existsSync(out)) {
      try {
        const body = JSON.parse(fs.readFileSync(out, 'utf8'))
        detail =
          body?.error?.userInfo?.NSLocalizedDescription?.string ??
          body?.error?.userInfo?.NSLocalizedFailureReason?.string ??
          body?.error?.localizedDescription ??
          detail
      } catch {}
      fs.rmSync(out, { force: true })
    }
    const failure = new Error(detail)
    failure.devicectl = true
    throw failure
  }
  const body = JSON.parse(fs.readFileSync(out, 'utf8'))
  fs.rmSync(out, { force: true })
  return body
}

/** The phrases devicectl uses when the phone will not take a launch (locked, untrusted, no Developer Mode). */
const NEEDS_PERSON = /locked|unlock|passcode|not trusted|untrusted|trust|developer mode|not paired|could not be unlocked/i

function lockState(deviceId) {
  const body = devicectl(['device', 'info', 'lockState', '--device', deviceId], 60000)
  return {
    passcodeRequired: body?.result?.passcodeRequired === true,
    unlockedSinceBoot: body?.result?.unlockedSinceBoot === true
  }
}

function installedApps(deviceId) {
  const body = devicectl(['device', 'info', 'apps', '--device', deviceId], 90000)
  return (body?.result?.apps ?? []).map((app) => ({
    bundleId: app.bundleIdentifier,
    version: app.version,
    url: app.url ?? null
  }))
}

/** Launch `bundle` with app arguments. `--terminate-existing` ends only this bundle's own process. */
function launch(deviceId, bundle, appArgs, { terminateExisting = true } = {}) {
  const body = devicectl(
    [
      'device', 'process', 'launch', '--device', deviceId,
      ...(terminateExisting ? ['--terminate-existing'] : []),
      // `--` first: the app's own -RCT_jsLocation is not a devicectl option
      '--', bundle, ...appArgs
    ],
    120000
  )
  return body?.result?.process?.processIdentifier ?? body?.result?.runningProcesses?.[0]?.processIdentifier ?? null
}

/** The pid of the process started from `appUrl` (the installed bundle's own directory), or null. */
function pidOfInstall(deviceId, appUrl) {
  if (!appUrl) return null
  try {
    const body = devicectl(['device', 'info', 'processes', '--device', deviceId], 90000)
    const prefix = appUrl.replace(/^file:\/\//, '')
    const hit = (body?.result?.runningProcesses ?? []).find((row) => {
      const exe = String(row.executable ?? '').replace(/^file:\/\//, '')
      return exe.startsWith(prefix)
    })
    return hit?.processIdentifier ?? null
  } catch {
    return null
  }
}

/** The phone's screen into `file` (what a person would have to tap, kept as evidence). Never throws. */
function screenshot(deviceId, file) {
  try {
    require('child_process').execFileSync('xcrun', ['devicectl', 'device', 'capture', 'screenshot', '--device', deviceId, '--destination', file], {
      stdio: 'ignore',
      timeout: 60000
    })
    return file
  } catch {
    return null
  }
}

module.exports = { devicectl, lockState, installedApps, launch, pidOfInstall, screenshot, NEEDS_PERSON }
