#!/usr/bin/env node
/*
 * "Can this machine build the native audio addon?"
 *
 * Checked before `npm run capture:addon` downloads or configures anything, so a
 * fresh clone gets one list of what is missing and how to fix it, instead of a
 * stack trace from the first command that fails. Issue #156: a Mac without
 * CMake printed only "cmake exited with null".
 *
 * Only what the builder cannot report clearly itself is checked: CMake on PATH
 * everywhere, and on macOS the developer tools CMake's compiler comes from.
 * Windows and Linux compilers are left to CMake: its Visual Studio generator
 * finds MSVC without cl.exe on PATH, so a probe here would refuse working
 * machines. Run this file directly to see the result without building.
 */
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')

const CMAKE_DOWNLOAD = 'https://cmake.org/download/'

class ToolchainError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolchainError'
  }
}

/** How to install CMake on this host, as the rest of a sentence. */
function cmakeInstallAdvice(hostPlatform = process.platform) {
  if (hostPlatform === 'darwin') return `Install it with \`brew install cmake\` (or from ${CMAKE_DOWNLOAD})`
  if (hostPlatform === 'win32') return `Install it with \`winget install Kitware.CMake\` (or from ${CMAKE_DOWNLOAD})`
  if (hostPlatform === 'linux') return "Install your distribution's cmake package (for example `sudo apt install cmake`)"
  return `Install it from ${CMAKE_DOWNLOAD}`
}

/** Where CMake installers put it when they leave PATH alone. */
function cmakeCandidateDirs(hostPlatform, env) {
  if (hostPlatform === 'darwin') {
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/Applications/CMake.app/Contents/bin',
      ...(env.HOME ? [join(env.HOME, 'Applications/CMake.app/Contents/bin')] : [])
    ]
  }
  if (hostPlatform === 'win32') {
    return [env.ProgramFiles, env['ProgramFiles(x86)']]
      .filter(Boolean)
      .map((dir) => join(dir, 'CMake', 'bin'))
  }
  return ['/usr/local/bin', '/snap/bin']
}

/** The first lines a failed tool printed, for quoting in a one-line problem. */
function failureDetail(result) {
  const text = `${result.stderr || ''}\n${result.stdout || ''}`.trim()
  if (text) return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' ')
  if (result.error) return result.error.message
  if (result.signal) return `killed by ${result.signal}`
  return `exit status ${result.status}`
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || ''
}

function checkCmake({ hostPlatform, env, spawn, exists }, report) {
  const result = spawn('cmake', ['--version'], { encoding: 'utf8', env, timeout: 60_000 })
  if (!result.error && result.status === 0) {
    report.found.push(firstLine(result.stdout) || 'cmake')
    return
  }
  const verify = 'then check that `cmake --version` works in a new terminal.'
  if (result.error?.code !== 'ENOENT') {
    report.problems.push(`CMake is on PATH but \`cmake --version\` failed: ${failureDetail(result)}. Reinstall CMake, ${verify}`)
    return
  }
  const binary = hostPlatform === 'win32' ? 'cmake.exe' : 'cmake'
  const installed = cmakeCandidateDirs(hostPlatform, env).find((dir) => exists(join(dir, binary)))
  if (!installed) {
    report.problems.push(`CMake is not installed. ${cmakeInstallAdvice(hostPlatform)}, ${verify}`)
  } else if (hostPlatform === 'win32') {
    report.problems.push(
      `CMake is installed in ${installed}, but that folder is not on PATH. ` +
      `Add it to your Path environment variable, ${verify}`
    )
  } else {
    report.problems.push(
      `CMake is installed in ${installed}, but that folder is not on PATH. ` +
      `Add \`export PATH="${installed}:$PATH"\` to your shell profile (~/.zshrc on macOS), ${verify}`
    )
  }
}

// By absolute path: macOS always ships both, and a stripped PATH (nix-shell
// --pure, an IDE) must not read as "no developer tools".
const XCODE_SELECT = '/usr/bin/xcode-select'
const XCRUN = '/usr/bin/xcrun'

/** Order matters: on a Mac with no developer tools, running xcrun or clang
 * opens Apple's install dialog, so they run only after xcode-select names a
 * developer directory that exists. */
function checkXcode({ env, spawn, exists }, report) {
  const selected = spawn(XCODE_SELECT, ['-p'], { encoding: 'utf8', env, timeout: 60_000 })
  if (selected.error?.code === 'ENOENT') return // cannot probe; CMake will report
  const developerDir = !selected.error && selected.status === 0 ? firstLine(selected.stdout) : ''
  if (!developerDir) {
    report.problems.push(
      'The Xcode Command Line Tools are not installed (they provide the C++ compiler). ' +
      'Run `xcode-select --install` and finish the installer.'
    )
    return
  }
  if (!exists(developerDir)) {
    report.problems.push(env.DEVELOPER_DIR
      ? `DEVELOPER_DIR is set to ${developerDir}, which does not exist. Unset it, or point it at an installed Xcode.`
      : `The selected developer tools folder ${developerDir} no longer exists. ` +
        'Run `xcode-select --install`, or `sudo xcode-select --reset` if Xcode is installed.')
    return
  }
  const compiler = spawn(XCRUN, ['clang++', '--version'], { encoding: 'utf8', env, timeout: 60_000 })
  if (!compiler.error && compiler.status === 0) {
    report.found.push(`${firstLine(compiler.stdout) || 'clang++'} from ${developerDir}`)
    return
  }
  const detail = failureDetail(compiler)
  const problem = /licen[cs]e/i.test(detail)
    ? `The Xcode license has not been accepted (${detail}). Run \`sudo xcodebuild -license accept\`.`
    : `The C++ compiler in ${developerDir} does not run: ${detail}. ` +
      'If this follows a macOS upgrade, reinstall the Command Line Tools from Software Update or with `xcode-select --install`.'
  // A CC/CXX override may not need Apple's clang; the build will say if it does.
  if (env.CC || env.CXX) report.warnings.push(problem)
  else report.problems.push(problem)
}

/** Every missing prerequisite at once, with the tools that were found. */
function diagnoseNativeToolchain({
  hostPlatform = process.platform,
  env = process.env,
  spawn = spawnSync,
  exists = existsSync
} = {}) {
  const report = { problems: [], warnings: [], found: [] }
  const context = { hostPlatform, env, spawn, exists }
  checkCmake(context, report)
  if (hostPlatform === 'darwin') checkXcode(context, report)
  return report
}

function toolchainReport(problems) {
  return [
    'The native audio addon cannot be built on this machine yet:',
    ...problems.map((problem) => `  - ${problem}`),
    'Fix these, then run `npm run capture:addon` again. ' +
      "The README's Develop section lists every prerequisite."
  ].join('\n')
}

/** Logs what was found; throws a ToolchainError listing every problem. */
function assertNativeToolchain(options = {}, log = console) {
  const report = diagnoseNativeToolchain(options)
  for (const warning of report.warnings) log.warn(`Warning: ${warning}`)
  if (report.problems.length) throw new ToolchainError(toolchainReport(report.problems))
  log.log(`Native toolchain: ${report.found.join('; ')}`)
  return report
}

if (require.main === module) {
  try {
    assertNativeToolchain()
  } catch (error) {
    console.error(error instanceof ToolchainError ? error.message : error)
    process.exitCode = 1
  }
}

module.exports = {
  ToolchainError,
  assertNativeToolchain,
  cmakeInstallAdvice,
  diagnoseNativeToolchain,
  toolchainReport
}
