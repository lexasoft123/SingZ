import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

type SpawnResult = {
  status: number | null
  signal: string | null
  stdout?: string
  stderr?: string
  error?: Error & { code?: string }
}
type Report = { problems: string[]; warnings: string[]; found: string[] }
type Options = {
  hostPlatform?: string
  env?: Record<string, string | undefined>
  spawn?: (command: string, args: string[]) => SpawnResult
  exists?: (path: string) => boolean
}

const require = createRequire(import.meta.url)
const toolchain = require('../../scripts/native-toolchain.cjs') as {
  ToolchainError: new (message: string) => Error
  assertNativeToolchain(options: Options, log: { log(line: string): void; warn(line: string): void }): Report
  diagnoseNativeToolchain(options: Options): Report
}

const ok = (stdout: string): SpawnResult => ({ status: 0, signal: null, stdout, stderr: '' })
const failed = (stderr: string, status = 1): SpawnResult => ({ status, signal: null, stdout: '', stderr })
const missing = (command: string): SpawnResult => ({
  status: null,
  signal: null,
  error: Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: 'ENOENT' })
})

const XCODE = '/Applications/Xcode.app/Contents/Developer'
const CLT = '/Library/Developer/CommandLineTools'

/** A host whose probes answer from `results`; anything unlisted is missing. */
function host(results: Record<string, SpawnResult>, paths: string[] = []) {
  const calls: string[] = []
  return {
    calls,
    spawn: (command: string, args: string[]) => {
      const key = [command, ...args].join(' ')
      calls.push(key)
      return results[key] ?? missing(command)
    },
    exists: (path: string) => paths.includes(path)
  }
}

const healthyMac = {
  'cmake --version': ok('cmake version 4.1.2\n\nCMake suite maintained and supported by Kitware.\n'),
  '/usr/bin/xcode-select -p': ok(`${XCODE}\n`),
  '/usr/bin/xcrun clang++ --version': ok('Apple clang version 21.0.0 (clang-2100.4.1.1)\nTarget: arm64-apple-darwin\n')
}

describe('native toolchain preflight', () => {
  it('passes a Mac with CMake and working developer tools, naming what it found', () => {
    const mac = host(healthyMac, [XCODE])
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...mac })
    expect(report.problems).toEqual([])
    expect(report.found).toEqual([
      'cmake version 4.1.2',
      `Apple clang version 21.0.0 (clang-2100.4.1.1) from ${XCODE}`
    ])
  })

  it('reports a missing CMake and missing Command Line Tools together, without running xcrun', () => {
    // Issue #156: a fresh Mac printed only "cmake exited with null".
    const mac = host({ '/usr/bin/xcode-select -p': failed('xcode-select: error: unable to get active developer directory', 2) })
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: { HOME: '/Users/singer' }, ...mac })
    expect(report.problems).toHaveLength(2)
    expect(report.problems[0]).toMatch(/^CMake is not installed\. Install it with `brew install cmake`/)
    expect(report.problems[1]).toMatch(/Command Line Tools are not installed.*`xcode-select --install`/)
    // With no developer tools, xcrun opens Apple's install dialog.
    expect(mac.calls).not.toContain('/usr/bin/xcrun clang++ --version')
  })

  it('finds a CMake that is installed but not on PATH and gives the PATH line', () => {
    const app = '/Applications/CMake.app/Contents/bin'
    const { 'cmake --version': _, ...rest } = healthyMac
    const mac = host(rest, [XCODE, join(app, 'cmake')])
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...mac })
    expect(report.problems).toEqual([
      `CMake is installed in ${app}, but that folder is not on PATH. ` +
        `Add \`export PATH="${app}:$PATH"\` to your shell profile (~/.zshrc on macOS), ` +
        'then check that `cmake --version` works in a new terminal.'
    ])
  })

  it('names a developer folder that no longer exists, and DEVELOPER_DIR when that set it', () => {
    const results = { ...healthyMac, '/usr/bin/xcode-select -p': ok('/nonexistent/dev\n') }
    const unset = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...host(results) })
    expect(unset.problems).toEqual([expect.stringMatching(
      /^The selected developer tools folder \/nonexistent\/dev no longer exists\..*xcode-select --reset/
    )])
    const set = toolchain.diagnoseNativeToolchain({
      hostPlatform: 'darwin', env: { DEVELOPER_DIR: '/nonexistent/dev' }, ...host(results)
    })
    expect(set.problems).toEqual([expect.stringMatching(/^DEVELOPER_DIR is set to \/nonexistent\/dev, which does not exist/)])
  })

  it('skips the Xcode probe rather than refusing when xcode-select itself is absent', () => {
    const { '/usr/bin/xcode-select -p': _, ...rest } = healthyMac
    const mac = host(rest, [XCODE])
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...mac })
    expect(report.problems).toEqual([])
    expect(mac.calls).toEqual(['cmake --version', '/usr/bin/xcode-select -p'])
  })

  it('quotes the compiler failure and recognizes an unaccepted Xcode license', () => {
    const license = host({
      ...healthyMac,
      '/usr/bin/xcrun clang++ --version': failed(
        'You have not agreed to the Xcode license agreements. Please run \'sudo xcodebuild -license\' from within a Terminal window to review and agree to the Xcode and Apple SDKs license.'
      )
    }, [XCODE])
    expect(toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...license }).problems)
      .toEqual([expect.stringMatching(/^The Xcode license has not been accepted \(You have not agreed.*\)\. Run `sudo xcodebuild -license accept`\.$/)])

    const broken = {
      ...healthyMac,
      '/usr/bin/xcode-select -p': ok(`${CLT}\n`),
      '/usr/bin/xcrun clang++ --version': failed(`xcrun: error: invalid active developer path (${CLT}), missing xcrun at: ${CLT}/usr/bin/xcrun`)
    }
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...host(broken, [CLT]) })
    expect(report.problems).toEqual([expect.stringContaining(
      `The C++ compiler in ${CLT} does not run: xcrun: error: invalid active developer path`
    )])
    expect(report.problems[0]).toMatch(/macOS upgrade/)

    // A CC/CXX override may not need Apple's clang: warn, let CMake decide.
    const custom = toolchain.diagnoseNativeToolchain({
      hostPlatform: 'darwin', env: { CXX: '/opt/llvm/bin/clang++' }, ...host(broken, [CLT])
    })
    expect(custom.problems).toEqual([])
    expect(custom.warnings).toEqual(report.problems)
  })

  it('checks only CMake on Windows and Linux, where CMake finds the compiler itself', () => {
    const programFiles = 'C:\\Program Files'
    const windows = host({}, [join(programFiles, 'CMake', 'bin', 'cmake.exe')])
    const report = toolchain.diagnoseNativeToolchain({ hostPlatform: 'win32', env: { ProgramFiles: programFiles }, ...windows })
    expect(report.problems).toEqual([expect.stringMatching(/^CMake is installed in .*CMake.bin, but that folder is not on PATH\. Add it to your Path/)])
    expect(windows.calls).toEqual(['cmake --version'])

    expect(toolchain.diagnoseNativeToolchain({ hostPlatform: 'win32', env: {}, ...host({}) }).problems)
      .toEqual([expect.stringMatching(/^CMake is not installed\. Install it with `winget install Kitware\.CMake`/)])

    const linux = host({ 'cmake --version': ok('cmake version 3.28.3\n') })
    expect(toolchain.diagnoseNativeToolchain({ hostPlatform: 'linux', env: {}, ...linux }))
      .toEqual({ problems: [], warnings: [], found: ['cmake version 3.28.3'] })
    expect(linux.calls).toEqual(['cmake --version'])
  })

  it('reports a CMake that is on PATH but fails to run', () => {
    const mac = host({ ...healthyMac, 'cmake --version': { status: null, signal: 'SIGKILL', stdout: '', stderr: '' } }, [XCODE])
    expect(toolchain.diagnoseNativeToolchain({ hostPlatform: 'darwin', env: {}, ...mac }).problems)
      .toEqual([expect.stringMatching(/^CMake is on PATH but `cmake --version` failed: killed by SIGKILL\. Reinstall CMake/)])
  })

  it('throws one ToolchainError listing every problem and logs the tools it found', () => {
    const lines: string[] = []
    const log = { log: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) }
    const report = toolchain.assertNativeToolchain({ hostPlatform: 'darwin', env: {}, ...host(healthyMac, [XCODE]) }, log)
    expect(report.problems).toEqual([])
    expect(lines).toEqual([`Native toolchain: cmake version 4.1.2; Apple clang version 21.0.0 (clang-2100.4.1.1) from ${XCODE}`])

    let thrown: unknown
    try {
      const bare = host({ '/usr/bin/xcode-select -p': failed('xcode-select: error: unable to get active developer directory', 2) })
      toolchain.assertNativeToolchain({ hostPlatform: 'darwin', env: {}, ...bare }, log)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(toolchain.ToolchainError)
    const message = (thrown as Error).message
    expect(message.split('\n')).toEqual([
      'The native audio addon cannot be built on this machine yet:',
      expect.stringMatching(/^ {2}- CMake is not installed\./),
      expect.stringMatching(/^ {2}- The Xcode Command Line Tools are not installed/),
      "Fix these, then run `npm run capture:addon` again. The README's Develop section lists every prerequisite."
    ])
  })
})
