import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { captureSourceFingerprint } from '../../src/main/capture'
import { machCanonicalSha256 as runtimeMachCanonicalSha256 } from '../../src/main/mach-canonical'

const require = createRequire(import.meta.url)
const artifacts = require('../../scripts/capture-artifact.cjs') as {
  assertHostCanBuildTarget(target: string, hostPlatform: string): void
  assertSourceFingerprintUnchanged(expected: string, actual: string, phase: string): void
  requestedCaptureTargets(args: string[], platform: string, arch: string): string[]
  readManifest(path: string): {
    sourceStamp: string
    artifactSha256: string
    target: string
  }
  replacePathPreserving(source: string, destination: string): void
  runtimeArtifact(
    root: string,
    target: string,
    stamp: string,
    artifactSha256: string,
    generation: string
  ): string
  validateCaptureBinary(addon: string, target: string): void
  verifyCaptureSnapshot(root: string, options: {
    expectedTargets: string | string[]
    electronVersion: string
    expectedSourceStamp?: string
    verifyBinary?: boolean
    allowSignedMacMutation?: boolean
    hostPlatform?: string
    verifySignedMac?: (path: string) => boolean
    canonicalMacDigest?: (path: string) => string
  }): { manifest: { sourceStamp: string; artifactSha256: string; target: string } }
  validCaptureArtifact(input: {
    addon: string
    sourceHash: string
    checksum: string
    expectedSourceStamp: string
  }): boolean
  machCanonicalSha256(path: string): string
}
const captureBuilder = require('../../scripts/build-capture-addon.cjs') as {
  captureBuildDirectory(root: string, target: string, override?: string): string
  findAddon(buildDir: string): string | null
  run(command: string, args: string[], cwd?: string): void
  spawnFailure(
    command: string,
    result: { status: number | null; signal: string | null; error?: Error & { code?: string } },
    hostPlatform?: string
  ): string | null
}
const dist = require('../../scripts/dist.cjs') as {
  electronBuilderArgs(args: string[]): string[]
  finalVerifyCaptureSnapshots(options: {
    projectRoot: string
    targets: string[]
    electronVersion: string
    fingerprint: () => string
    verifySnapshot: (root: string, options: {
      expectedTargets: string | string[]
      electronVersion: string
      expectedSourceStamp: string
    }) => void
  }): void
  hasExplicitPublishArg(args: string[]): boolean
  spawnOptions(command: string, platform?: string): {
    cwd: string
    stdio: string
    shell: boolean
  }
}
const afterPack = require('../../scripts/afterPack.cjs') as {
  materializeLinkedEngines(engines: string): void
  verifyCopiedCapture(context: {
    electronPlatformName: string
    arch: number | string
    appOutDir: string
    packager: { appInfo: { productFilename: string } }
  }, overrides: {
    sourceStamp: string
    electronVersion: string
    verifySnapshot: (root: string, options: {
      expectedTargets: string
      electronVersion: string
      expectedSourceStamp: string
    }) => void
  }): { engines: string; expectedTargets: string }
}

const root = process.cwd()
// A Windows checkout can be CRLF; the multi-line toContain assertions embed
// bare \n, so normalize every read.
const read = (path: string): string =>
  readFileSync(resolve(root, path), 'utf8').replaceAll('\r\n', '\n')

describe('capture CMake build reuse', () => {
  function fixture() {
    const checkout = mkdtempSync(join(tmpdir(), 'singz-capture-build-path-'))
    const build = join(checkout, 'build', 'native', 'qualified')
    mkdirSync(build, { recursive: true })
    writeFileSync(join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${checkout}\n`)
    return { checkout, build }
  }
  it('keeps the default path and accepts an existing same-checkout build by relative or absolute path', () => {
    const { checkout, build } = fixture()
    try {
      expect(captureBuilder.captureBuildDirectory(checkout, 'linux-arm64')).toBe(join(checkout, 'build', 'capture-linux-arm64'))
      expect(captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', 'build/native/qualified')).toBe(build)
      expect(captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', build)).toBe(build)
    } finally { rmSync(checkout, { recursive: true, force: true }) }
  })
  it('rejects escaped paths, unconfigured directories and CMake trees belonging to a sibling', () => {
    const { checkout, build } = fixture()
    const sibling = mkdtempSync(join(tmpdir(), 'singz-capture-sibling-'))
    try {
      for (const path of ['../sibling-build', 'build/../outside', sibling, 'build'])
        expect(() => captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', path)).toThrow(/beneath/)
      expect(() => captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', 'build/not-yet-created')).toThrow(/existing configured/)
      writeFileSync(join(build, 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${sibling}\n`)
      expect(() => captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', build)).toThrow(/different source checkout/)
    } finally {
      rmSync(checkout, { recursive: true, force: true })
      rmSync(sibling, { recursive: true, force: true })
    }
  })
  it('rejects linked components even when the final requested directory does not exist', () => {
    const { checkout, build } = fixture()
    const sibling = mkdtempSync(join(tmpdir(), 'singz-capture-linked-build-'))
    try {
      symlinkSync(sibling, join(checkout, 'build', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', 'build/linked/future')).toThrow(/symbolic links/)
      symlinkSync(build, join(checkout, 'build', 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => captureBuilder.captureBuildDirectory(checkout, 'linux-arm64', 'build/alias')).toThrow(/symbolic links/)
    } finally {
      rmSync(checkout, { recursive: true, force: true })
      rmSync(sibling, { recursive: true, force: true })
    }
  })
})

describe('capture builder tool failures', () => {
  const enoent = (command: string) =>
    Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: 'ENOENT' })

  it('names a missing tool instead of reporting exit status null', () => {
    // Issue #156: a fresh macOS clone without CMake printed only
    // "cmake exited with null", which read as a crash inside the build.
    expect(() => captureBuilder.run('singz-tool-that-is-not-installed', [])).toThrow(
      /^singz-tool-that-is-not-installed was not found on PATH\. .*README's Develop section/
    )
    for (const [host, hint] of [
      ['darwin', /brew install cmake/],
      ['win32', /winget install Kitware\.CMake/],
      ['linux', /cmake package/]
    ] as const) {
      const message = captureBuilder.spawnFailure(
        'cmake', { status: null, signal: null, error: enoent('cmake') }, host
      )
      expect(message).toMatch(/^cmake was not found on PATH\. Install /)
      expect(message).toMatch(hint)
      expect(message).toContain('npm run capture:addon')
      expect(message).not.toMatch(/exited with/)
    }
  })

  it('checks the toolchain before downloading or configuring, and prints its report without a stack', () => {
    const source = read('scripts/build-capture-addon.cjs')
    const main = source.slice(source.indexOf('async function main()'), source.indexOf('if (runningAsScript)'))
    const cacheMiss = main.slice(main.indexOf('console.log(`cached:'))
    const preflight = cacheMiss.indexOf('assertNativeToolchain()')
    expect(preflight).toBeGreaterThan(0)
    for (const later of ['downloadHeaderFile(', "run('cmake'"])
      expect(cacheMiss.indexOf(later)).toBeGreaterThan(preflight)
    // Broken Mac developer tools fail Apple's git shim inside the fingerprint first.
    expect(main).toMatch(/^ {2}const fingerprint = initialSourceFingerprint\(\)$/m)
    expect(source).toContain('console.error(error instanceof ToolchainError ? error.message : error)')
  })

  it('reports signals and exit codes as they happened', () => {
    expect(captureBuilder.spawnFailure('cmake', { status: null, signal: 'SIGKILL' }))
      .toBe('cmake was killed by SIGKILL')
    expect(captureBuilder.spawnFailure('cmake', { status: 1, signal: null })).toBe('cmake exited with 1')
    expect(captureBuilder.spawnFailure('cmake', {
      status: null, signal: null, error: Object.assign(new Error('spawnSync cmake EACCES'), { code: 'EACCES' })
    })).toBe('cmake could not be started: spawnSync cmake EACCES')
    expect(captureBuilder.spawnFailure('cmake', { status: 0, signal: null })).toBeNull()
    expect(() => captureBuilder.run(process.execPath, ['-e', 'process.exit(3)'])).toThrow(/exited with 3$/)
    expect(() => captureBuilder.run(process.execPath, ['-e', ''])).not.toThrow()
  })
})

describe('Electron capture addon build', () => {
  it('keeps desktop playback on the strict v4 prepare and complete status contract', () => {
    const bridge = read('native/electron/playback_addon_bridge.cpp')
    const addon = read('native/electron/capture_addon.cpp')
    expect(bridge).toContain('capability != nativePlaybackSessionCapabilityTag()')
    expect(bridge).toContain('version != kDesktopPlaybackContractVersion')
    expect(bridge).toContain('{"capability", "provider", "accessMode", "outputDeviceUid", "outputChannels", "sampleRate",')
    expect(bridge).toContain('config.exclusive = accessMode == "exclusive"')
    expect(bridge).toContain('playback.provider == "asio"')
    expect(bridge).toContain('explicitProviderFailure ? "provider-failure" : nullptr')
    expect(bridge).toContain('playback.backendFactory(provider, &unavailableReason)')
    expect(bridge).toContain('consumeProviderDeviceUid(provider, &config.outputDeviceUid)')
    expect(bridge).toContain('playback.session.replaceAudioHostBackend(std::move(backend))')
    const session = read('native/playback/native_playback_session.cpp')
    expect(session).toContain('hostConfig.exclusive = config.exclusive')
    expect(addon).toContain('probeWindowsAudioHostProvider(')
    expect(addon).toContain('provider + ":" + uid')
    expect(addon).toContain('{"audioHostProviders", nullptr, audioHostProviders')
    for (const recursiveObject of [
      '{"version", "transport", "cues"}',
      // Five keys, the same five the phones accept and the contract doc
      // names. This pin read the FOUR-key list for a long time, which made
      // it a pin on the drift itself: without the anchor the desktop facade
      // could only place a mid-song count-in by moving the entry, and that
      // turned the core's timeline relative while every seek stayed
      // absolute. A source-text pin can only hold a contract it was written
      // against; the phones' own schema test is the one that named the key.
      '{"entrySeconds", "countInAnchorSeconds",',
      '{"click", "countInBars", "volume", "accent",',
      '{"beats", "beatsPerBar", "downbeat", "downbeats"}',
      '{"mode", "periodFrames", "windows", "laneIds",',
      '{"startProjectFrame", "endProjectFrame"}',
      '{"state", "loop"}',
      '{"id", "path", "gain", "muted", "solo", "sourceKey", "waveform"}',
      '{"format", "engine", "nodes", "connections"}',
      '{"id", "type", "typeVersion", "execution",',
      '{"inputs", "outputs"}',
      '{"kind", "laneId"}',
      '{"from", "to"}',
      '{"node", "port"}'
    ]) expect(bridge).toContain(recursiveObject)
    expect(bridge).toContain('nodeCount > zdsp::kMaximumGraphNodes')
    expect(bridge).toContain('connectionCount > zdsp::kMaximumGraphConnections')
    expect(bridge).toContain('"countInBars", 0, 2')
    expect(bridge).toContain('grid.beats.size() < 2')
    expect(bridge).toContain('kPlaybackCueMaximumEvents')
    expect(bridge).toContain('kNativePlaybackMaximumTrainingWindows')

    // The projected status keys used to be 31 names typed out here. They are
    // in tests/shared/native-playback-bridge-manifest.json now, checked as an
    // exact set by native-playback-bridge-manifest.test.ts against the same
    // list the two phone bridges answer to — a contains-list of 31 could not
    // see a 32nd key appear, nor one bridge drifting from another.
    expect(bridge).toContain('validGraphSnapshot(status)')
    expect(bridge).toContain('static_cast<uint64_t>(source.graphArenaBytes)')
    expect(session).toContain('result.graphArenaBytes = impl_->prepared->graphArenaBytes')
    expect(session).toContain('graphArenaBytes = arenaBytes.capacity()')
    expect(bridge).toContain('setCounter(env, node, "id", source.id)')
    expect(bridge).toContain('setCounter(env, node, "typeHigh", source.typeHigh)')
    expect(bridge).toContain('setCounter(env, connection, "sourceNodeId", source.sourceNodeId)')
    expect(bridge).toContain('kNativePlaybackMaximumGraphConnections')
    expect(bridge).toContain('return makeNull(env)')
  })

  it('uses the Windows command shell only for fixed cmd shims', () => {
    expect(dist.spawnOptions('npm.cmd', 'win32')).toMatchObject({ shell: true })
    expect(dist.spawnOptions('npm', 'win32')).toMatchObject({ shell: false })
    expect(dist.spawnOptions('node.exe', 'win32')).toMatchObject({ shell: false })
    expect(dist.spawnOptions('npm.cmd', 'darwin')).toMatchObject({ shell: false })
    expect(read('scripts/dist.cjs')).toContain('if (result.error)')
  })
  it.runIf(process.platform === 'darwin')(
    'keeps build-time and packaged-runtime Mach-O canonicalization identical',
    () => {
      expect(artifacts.machCanonicalSha256(process.execPath)).toBe(
        runtimeMachCanonicalSha256(process.execPath)
      )
    }
  )
  it('delay-loads node.exe and resolves imports from the actual host process', () => {
    const cmake = read('CMakeLists.txt')
    const hook = read('native/electron/win_delay_load_hook.cc')

    expect(cmake).toContain('target_sources(singz_capture PRIVATE\n      native/electron/win_delay_load_hook.cc)')
    expect(cmake).toContain('target_link_options(singz_capture PRIVATE "/DELAYLOAD:node.exe")')
    expect(cmake).toContain('delayimp')
    expect(hook).toContain('GetModuleHandleW(nullptr)')
    expect(hook).toContain('__pfnDliNotifyHook2 = loadHostBinary')
  })

  it('retires capture on renderer crash, navigation and app quit', () => {
    const main = read('src/main/index.ts')
    expect(main).toContain("sender.on('render-process-gone', detached)")
    expect(main).toContain("sender.on('did-start-navigation'")
    expect(main).toContain('if (isMainFrame && !inPlace) detached()')
    const quitHandler = main.slice(main.indexOf("app.on('before-quit',"), main.indexOf("app.on('window-all-closed',"))
    expect(quitHandler).toMatch(/app\.on\('before-quit',\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/)
    expect(quitHandler).toContain('captureOwner.stop()')
  })

  it('binds renderer cleanup before every asynchronous audio startup', () => {
    const main = read('src/main/index.ts')
    for (const [channel, invocation, sender] of [
      ["'capture:begin'", 'await captureOwner.begin(', 'e.sender'],
      ["'audio-host:microphone-mix-configure'", 'await captureOwner.configureMicrophoneMix(', 'event.sender']
    ]) {
      const start = main.indexOf(channel)
      const call = main.indexOf(invocation, start)
      const bind = main.indexOf(`bindNativeAudioCleanup(${sender})`, start)
      expect(start).toBeGreaterThan(0)
      expect(bind).toBeGreaterThan(start)
      expect(bind).toBeLessThan(call)
    }
  })

  it('fences playback ownership across asynchronous capability discovery', () => {
    const main = read('src/main/index.ts')
    const start = main.indexOf("'audio-host:playback-prepare'")
    const bind = main.indexOf('const callerIsCurrent = bindNativeAudioCleanup(event.sender)', start)
    const lookup = main.indexOf('await captureOwner.playbackCapability()', start)
    const fence = main.indexOf('if (!callerIsCurrent())', lookup)
    const prepare = main.indexOf('await captureOwner.preparePlayback(', lookup)
    expect(bind).toBeGreaterThan(start)
    expect(bind).toBeLessThan(lookup)
    expect(fence).toBeGreaterThan(lookup)
    expect(fence).toBeLessThan(prepare)
    expect(main).toContain('return () => !sender.isDestroyed() && lifetime.epoch === epoch')
  })

  it('keeps only the latest scalar window instead of a deep TSFN FIFO', () => {
    const addon = read('native/electron/capture_addon.cpp')
    expect(addon).toContain('std::atomic<CaptureEvent*> latest')
    expect(addon).toContain('AnalysisWindow window;')
    expect(addon).toContain('new CaptureEvent{source, analyzer.detectorName(), analyzer.inferenceMs(), analyzer.harmonicCorrected()}')
    expect(addon).toContain('name, 1, 1,')
    expect(addon).toContain('overwrittenWindows')
    expect(addon).not.toContain('name, 64, 1,')
  })

  it('gives every checkout fingerprint an immutable runtime path', () => {
    const first = artifacts.runtimeArtifact(
      '/checkout-a', 'darwin-arm64', 'a'.repeat(40), '1'.repeat(64), 'generation-a'
    )
    const sibling = artifacts.runtimeArtifact(
      '/checkout-b', 'darwin-arm64', 'a'.repeat(40), '1'.repeat(64), 'generation-a'
    )
    const changedSource = artifacts.runtimeArtifact(
      '/checkout-a', 'darwin-arm64', 'b'.repeat(40), '1'.repeat(64), 'generation-a'
    )
    const changedBinary = artifacts.runtimeArtifact(
      '/checkout-a', 'darwin-arm64', 'a'.repeat(40), '2'.repeat(64), 'generation-b'
    )
    expect(new Set([first, sibling, changedSource, changedBinary]).size).toBe(4)
    expect(first.replaceAll('\\', '/')).toContain(`/${'1'.repeat(64)}/generation-a/`)
    expect(first.replaceAll('\\', '/')).not.toContain('/vendor/')
  })

  it('uses the same native-source fingerprint in the builder and app loader', () => {
    expect(read('scripts/build-capture-addon.cjs')).toContain("'native/playback'")
    expect(read('src/main/capture.ts')).toContain("'native/playback'")
    const electronVersion = JSON.parse(read('node_modules/electron/package.json')).version as string
    const built = spawnSync(
      process.execPath,
      [resolve(root, 'scripts/build-capture-addon.cjs'), '--print-source-fingerprint'],
      { cwd: root, encoding: 'utf8' }
    )
    expect(built.status).toBe(0)
    expect(built.stdout.trim()).toBe(captureSourceFingerprint(root, electronVersion))
    // Builder (explicit target) and loader agree for both the Linux Box build,
    // which compiles LoopZ routing, and Desktop builds, which do not.
    const byPlatform = new Map<string, string>()
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const targeted = spawnSync(
        process.execPath,
        [resolve(root, 'scripts/build-capture-addon.cjs'), `${platform}-${process.arch}`, '--print-source-fingerprint'],
        { cwd: root, encoding: 'utf8' }
      )
      expect(targeted.status, targeted.stderr).toBe(0)
      expect(targeted.stdout.trim()).toBe(captureSourceFingerprint(root, electronVersion, platform))
      byPlatform.set(platform, targeted.stdout.trim())
    }
    expect(byPlatform.get('darwin')).toBe(byPlatform.get('win32'))
    expect(byPlatform.get('linux')).not.toBe(byPlatform.get('darwin'))
  })

  it('requires a clean LoopZ checkout only where Box LoopZ routing is compiled', () => {
    const gitlink = require('../../scripts/zcore-gitlink.cjs') as {
      boxLoopzRoutingEnabled(platform: string): boolean
      loopzFingerprintInputs(root: string, platform: string): unknown
    }
    // An unrelated empty directory has no LoopZ submodule (nor any Git index).
    const missing = mkdtempSync(join(tmpdir(), 'singz-no-loopz-'))
    try {
      expect(gitlink.boxLoopzRoutingEnabled('linux')).toBe(true)
      for (const platform of ['darwin', 'win32']) {
        expect(gitlink.boxLoopzRoutingEnabled(platform)).toBe(false)
        expect(gitlink.loopzFingerprintInputs(missing, platform)).toBeNull()
      }
      expect(() => gitlink.loopzFingerprintInputs(missing, 'linux')).toThrow()
    } finally {
      rmSync(missing, { recursive: true, force: true })
    }
    expect(read('scripts/build-capture-addon.cjs'))
      .toContain("-DSINGZ_BOX_LOOPZ_ROUTING=${boxLoopzRoutingEnabled(platform) ? 'ON' : 'OFF'}")
  })

  it('invalidates a checksummed artifact after its bytes are corrupted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-artifact-'))
    try {
      const addon = join(dir, 'singz-capture.node')
      const bytes = Buffer.from('known-good-native-artifact')
      const sourceStamp = 'a'.repeat(40)
      writeFileSync(addon, bytes)
      writeFileSync(`${addon}.source-hash`, sourceStamp)
      writeFileSync(`${addon}.sha256`, createHash('sha256').update(bytes).digest('hex'))
      const input = {
        addon,
        sourceHash: `${addon}.source-hash`,
        checksum: `${addon}.sha256`,
        expectedSourceStamp: sourceStamp
      }
      expect(artifacts.validCaptureArtifact(input)).toBe(true)
      writeFileSync(addon, 'corrupt')
      expect(artifacts.validCaptureArtifact(input)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps package flags to every requested capture target', () => {
    expect(artifacts.requestedCaptureTargets(['--linux', '--x64'], 'linux', 'x64')).toEqual(['linux-x64'])
    expect(artifacts.requestedCaptureTargets(['-l', '--arm64'], 'linux', 'arm64')).toEqual(['linux-arm64'])
    expect(() => artifacts.assertHostCanBuildTarget('linux-x64', 'linux')).not.toThrow()
    expect(artifacts.requestedCaptureTargets(['--mac', '--x64'], 'darwin', 'arm64')).toEqual([
      'darwin-x64'
    ])
    expect(artifacts.requestedCaptureTargets(['--mac', '--universal'], 'darwin', 'arm64')).toEqual([
      'darwin-arm64', 'darwin-x64'
    ])
    expect(artifacts.requestedCaptureTargets(
      ['--mac', '--arm64', '--x64'], 'darwin', 'arm64'
    )).toEqual(['darwin-arm64', 'darwin-x64'])
    expect(() => artifacts.requestedCaptureTargets(['--win'], 'darwin', 'arm64')).toThrow(
      'Cross-OS capture packaging is not configured'
    )
    expect(() => artifacts.requestedCaptureTargets(['--mac'], 'win32', 'x64')).toThrow(
      'Cross-OS capture packaging is not configured'
    )
    expect(artifacts.requestedCaptureTargets(['--win'], 'win32', 'x64')).toEqual(['win32-x64'])
    expect(() => artifacts.requestedCaptureTargets(['--win', '--arm64'], 'win32', 'x64')).toThrow(
      'Windows capture packaging is x64 only'
    )
    expect(() => artifacts.requestedCaptureTargets(['--universal'], 'win32', 'x64')).toThrow(
      'Universal capture packaging is macOS only'
    )
    expect(artifacts.requestedCaptureTargets([], 'darwin', 'arm64')).toEqual(['darwin-arm64'])
    expect(() => artifacts.assertHostCanBuildTarget('win32-x64', 'darwin')).toThrow(
      'Cross-OS capture builds are not configured'
    )
    expect(() => artifacts.assertHostCanBuildTarget('darwin-x64', 'darwin')).not.toThrow()
  })

  it('validates Linux ELF identity and refuses truncated, executable, and wrong-ISA artifacts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-elf-'))
    const addon = join(dir, 'capture.node')
    const bytes = Buffer.alloc(64)
    bytes.set([0x7f, 69, 76, 70, 2, 1, 1])
    bytes.writeUInt16LE(3, 16)
    bytes.writeUInt16LE(62, 18)
    bytes.writeUInt32LE(1, 20)
    bytes.writeUInt16LE(64, 52)
    try {
      writeFileSync(addon, bytes)
      expect(() => artifacts.validateCaptureBinary(addon, 'linux-x64')).not.toThrow()
      expect(() => artifacts.validateCaptureBinary(addon, 'linux-arm64')).toThrow('ELF64')
      bytes.writeUInt16LE(183, 18)
      writeFileSync(addon, bytes)
      expect(() => artifacts.validateCaptureBinary(addon, 'linux-arm64')).not.toThrow()
      bytes.writeUInt16LE(2, 16)
      writeFileSync(addon, bytes)
      expect(() => artifacts.validateCaptureBinary(addon, 'linux-arm64')).toThrow('ELF64')
      writeFileSync(addon, bytes.subarray(0, 30))
      expect(() => artifacts.validateCaptureBinary(addon, 'linux-arm64')).toThrow('ELF64')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects builder target syntax the capture pipeline cannot reproduce exactly', () => {
    for (const args of [
      ['--linux'], ['-l'], ['--ia32'], ['--armv7l'], ['-o'],
      ['--x64=false'], ['--arm64=false'], ['--universal=false'],
      ['--mac=false'], ['--win=false'], ['dmg:x64'], ['nsis:arm64']
    ]) {
      expect(
        () => artifacts.requestedCaptureTargets(args, 'darwin', 'arm64'),
        args.join(' ')
      ).toThrow()
    }
    expect(() => artifacts.requestedCaptureTargets(
      ['--mac', '--universal', '--x64'], 'darwin', 'arm64'
    )).toThrow('Do not combine --universal')

    for (const arg of [
      '-mw', '-mwl', '-mp', '-wp', '-pfoo',
      '--prepackaged', '--prepackaged=dist/old', '--pd', '--pd=dist/old',
      '--projectDir', '--projectDir=elsewhere', '--projectDir.foo=bar',
      '--project', '--project=elsewhere',
      '-c', '-c=other.yml', '-c.foo=bar', '--config', '--config=other.yml', '--config.foo=bar'
    ]) {
      expect(
        () => artifacts.requestedCaptureTargets([arg], 'darwin', 'arm64'),
        arg
      ).toThrow()
    }
    expect(artifacts.requestedCaptureTargets(['-m'], 'darwin', 'arm64')).toEqual(['darwin-arm64'])
    expect(artifacts.requestedCaptureTargets(['-w'], 'win32', 'x64')).toEqual(['win32-x64'])
    expect(artifacts.requestedCaptureTargets(['-p=never'], 'darwin', 'arm64')).toEqual([
      'darwin-arm64'
    ])
    for (const args of [
      ['publish', '-f', 'old', '-p', 'always'],
      ['start'], ['install-app-deps'], ['node-gyp-rebuild'],
      ['create-self-signed-cert'], ['clear-cache'], ['--'],
      ['--mac', '--x64', '--no-x64', '--dir']
    ]) {
      expect(
        () => artifacts.requestedCaptureTargets(args, 'darwin', 'arm64'),
        args.join(' ')
      ).toThrow()
    }
    for (const flag of [
      '--no-arm64', '--no-universal', '--no-mac', '--no-macos', '--no-m',
      '--no-win', '--no-windows', '--no-w', '--no-linux', '--no-l',
      '--no-ia32', '--no-armv7l', '--no-o', '--no-x64=true', '--no-arm64=false'
    ]) {
      expect(() => artifacts.requestedCaptureTargets([flag], 'darwin', 'arm64')).toThrow(
        'Negated electron-builder build-selection flags'
      )
    }
    expect(artifacts.requestedCaptureTargets(['build', '--mac'], 'darwin', 'arm64')).toEqual([
      'darwin-arm64'
    ])
  })

  it('preserves every explicit electron-builder publish spelling', () => {
    for (const args of [
      ['--publish', 'always'], ['--publish=always'], ['-p', 'always'], ['-p=always']
    ]) {
      expect(dist.hasExplicitPublishArg(args)).toBe(true)
      expect(dist.electronBuilderArgs(args)).toEqual(args)
    }
    expect(dist.electronBuilderArgs(['--mac', '--dir'])).toEqual([
      '--mac', '--dir', '--publish', 'never'
    ])
  })

  it('selects only the generator-configured Release addon from a reused build tree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-multiconfig-'))
    try {
      mkdirSync(join(dir, 'Debug'), { recursive: true })
      mkdirSync(join(dir, 'Release'), { recursive: true })
      writeFileSync(join(dir, 'Debug', 'singz-capture.node'), 'stale debug')
      writeFileSync(join(dir, 'Release', 'singz-capture.node'), 'fresh release')
      writeFileSync(
        join(dir, 'CMakeCache.txt'),
        'CMAKE_CONFIGURATION_TYPES:STRING=Debug;Release;RelWithDebInfo\n'
      )
      expect(captureBuilder.findAddon(dir)).toBe(
        join(dir, 'Release', 'singz-capture.node')
      )
      rmSync(join(dir, 'Release', 'singz-capture.node'))
      expect(captureBuilder.findAddon(dir)).toBeNull()

      writeFileSync(join(dir, 'CMakeCache.txt'), 'CMAKE_BUILD_TYPE:STRING=Release\n')
      writeFileSync(join(dir, 'singz-capture.node'), 'single-config release')
      expect(captureBuilder.findAddon(dir)).toBe(join(dir, 'singz-capture.node'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rechecks source identity immediately at the packaging boundary', () => {
    const sourceStamp = 'e'.repeat(40)
    const seen: Array<{ root: string; source: string }> = []
    dist.finalVerifyCaptureSnapshots({
      projectRoot: '/checkout',
      targets: ['darwin-arm64'],
      electronVersion: '43.2.0',
      fingerprint: () => sourceStamp,
      verifySnapshot: (snapshotRoot, options) => {
        seen.push({ root: snapshotRoot, source: options.expectedSourceStamp })
      }
    })
    expect(seen).toEqual([{
      root: join('/checkout', 'build', 'capture-package', 'darwin-arm64'),
      source: sourceStamp
    }])

    let calls = 0
    expect(() => dist.finalVerifyCaptureSnapshots({
      projectRoot: '/checkout',
      targets: ['darwin-arm64'],
      electronVersion: '43.2.0',
      fingerprint: () => (++calls === 1 ? sourceStamp : 'f'.repeat(40)),
      verifySnapshot: () => undefined
    })).toThrow('Capture native sources changed during final packaging verification')

    const fixture = mkdtempSync(join(tmpdir(), 'singz-capture-final-verify-'))
    try {
      const snapshot = join(fixture, 'build', 'capture-package', 'darwin-arm64')
      mkdirSync(snapshot, { recursive: true })
      const addon = join(snapshot, 'singz-capture.node')
      const bytes = Buffer.from('artifact built before the source edit')
      const artifactSha256 = createHash('sha256').update(bytes).digest('hex')
      writeFileSync(addon, bytes)
      writeFileSync(`${addon}.source-hash`, sourceStamp)
      writeFileSync(`${addon}.sha256`, artifactSha256)
      writeFileSync(join(snapshot, 'singz-capture.manifest.json'), JSON.stringify({
        format: 1,
        target: 'darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
        electronVersion: '43.2.0',
        sourceStamp,
        artifactSha256,
        machCanonicalSha256: '6'.repeat(64),
        generation: 'before-edit',
        addon: 'singz-capture.node'
      }))
      expect(() => dist.finalVerifyCaptureSnapshots({
        projectRoot: fixture,
        targets: ['darwin-arm64'],
        electronVersion: '43.2.0',
        fingerprint: () => 'f'.repeat(40),
        verifySnapshot: (snapshotRoot, options) => {
          artifacts.verifyCaptureSnapshot(snapshotRoot, { ...options, verifyBinary: false })
        }
      })).toThrow(`Capture artifact source ${sourceStamp}, expected ${'f'.repeat(40)}`)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  it('rejects a build result if its source fingerprint changed', () => {
    expect(() => artifacts.assertSourceFingerprintUnchanged('a', 'b', 'during the build')).toThrow(
      'Capture native sources changed during the build'
    )
    expect(() => artifacts.assertSourceFingerprintUnchanged('a', 'a', 'during the build')).not.toThrow()
  })

  it('configures optimized Release output for single-config generators', () => {
    expect(read('scripts/build-capture-addon.cjs')).toContain("'-DCMAKE_BUILD_TYPE=Release'")
  })

  it('validates a Windows artifact as PE x64 without loading it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-pe-'))
    try {
      const addon = join(dir, 'singz-capture.node')
      const bytes = Buffer.alloc(256)
      bytes.write('MZ', 0, 'ascii')
      bytes.writeUInt32LE(0x80, 0x3c)
      bytes.write('PE\0\0', 0x80, 'binary')
      bytes.writeUInt16LE(0x8664, 0x84)
      writeFileSync(addon, bytes)
      expect(() => artifacts.validateCaptureBinary(addon, 'win32-x64')).not.toThrow()
      bytes.writeUInt16LE(0x014c, 0x84)
      writeFileSync(addon, bytes)
      expect(() => artifacts.validateCaptureBinary(addon, 'win32-x64')).toThrow('not a PE x64')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('packages and smoke-checks one coherent worktree-local snapshot', () => {
    const packageJson = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    const builder = read('electron-builder.yml')
    const smoke = read('tests/e2e/capture-addon-smoke.cjs')
    const checks = read('.github/workflows/checks.yml')
    expect(packageJson.scripts.dist).toBe('node scripts/dist.cjs')
    expect(builder).toContain('from: build/capture-package/darwin-${arch}')
    expect(builder).toContain('from: build/capture-package/win32-x64')
    expect(builder).toContain("x64ArchFiles: '**/engines/singz-capture.node'")
    expect(builder.match(/singz-capture\.node\.source-hash/g)).toHaveLength(3)
    expect(builder.match(/singz-capture\.node\.sha256/g)).toHaveLength(3)
    expect(builder.match(/singz-capture\.manifest\.json/g)).toHaveLength(3)
    expect(smoke).toContain('verifyCaptureArtifact({')
    expect(smoke).toContain('expectedSourceStamp: expectsCurrentSource ? sourceFingerprint() : undefined')
    expect(smoke).toContain("assert.equal(addon.buildInfo.sourceStamp, manifest.sourceStamp")
    expect(smoke).toContain(
      "const PLAYBACK_CAPABILITY = 'singz.native.playback-session.anchored-preview.v4'"
    )
    expect(smoke).toContain('assert.equal(playback.graphArenaBytes, \'0\')')
    expect(smoke).toContain('BigInt(prepared.graphArenaBytes) > 0n')
    expect(smoke).toContain("assert.equal(prepared.state, 'prepared')")
    expect(smoke).toContain(
      "assert.equal(playback.graphSnapshot, null, 'unloaded status has no guessed graph')"
    )
    expect(smoke).toContain('graphDocument: {')
    expect(smoke).toContain("capability: 'singz.native.playback-session.unknown.v99'")
    expect(smoke).toContain("Object.entries(strictPlaybackConfig).filter(([name]) => name !== 'capability')")
    expect(smoke).toContain("assert.equal(hostDevices.provider, expectedProvider)")
    expect(smoke).toContain("assert.equal(device.accessMode, process.platform === 'linux' ? 'exclusive' : 'shared')")
    expect(packageJson.scripts['capture:verify']).toContain('--current-source')
    expect(read('tests/e2e/capture-addon-hardware.cjs')).toContain(
      'expectedSourceStamp: sourceFingerprint()'
    )
    expect(checks).toContain('runs-on: macos-15-intel')
    expect(checks).toContain('  capture-macos:\n')
    expect(checks).toContain('npm run dist -- --win --x64 --dir')
    expect(checks).toContain('> vendor/win32-x64/singz-analyze\n')
    expect(checks).not.toContain('whisper-cli')
    expect(checks).toContain('dist/win-unpacked/resources/engines/singz-capture.node --current-source')
    expect(checks).toContain('capture-addon-signed-mac.cjs dist/mac-universal/SingZ.app')
    expect(smoke).toContain("assert.equal(addon.buildInfo.electronVersion, process.versions.electron")

    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-package-'))
    try {
      const addon = join(dir, 'singz-capture.node')
      const bytes = Buffer.from('package-snapshot')
      const sourceStamp = 'c'.repeat(40)
      const artifactSha256 = createHash('sha256').update(bytes).digest('hex')
      const canonicalSha256 = '5'.repeat(64)
      writeFileSync(addon, bytes)
      writeFileSync(`${addon}.source-hash`, sourceStamp)
      writeFileSync(`${addon}.sha256`, artifactSha256)
      const manifestPath = join(dir, 'singz-capture.manifest.json')
      writeFileSync(manifestPath, JSON.stringify({
        format: 1,
        target: 'darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
        electronVersion: '43.2.0',
        sourceStamp,
        artifactSha256,
        machCanonicalSha256: canonicalSha256,
        generation: 'generation-c',
        addon: 'singz-capture.node'
      }))
      const { manifest } = artifacts.verifyCaptureSnapshot(dir, {
        expectedTargets: 'darwin-arm64',
        electronVersion: '43.2.0',
        verifyBinary: false,
        canonicalMacDigest: () => canonicalSha256
      })
      expect(manifest).toMatchObject({ sourceStamp, artifactSha256, target: 'darwin-arm64' })
      expect(artifacts.validCaptureArtifact({
        addon,
        sourceHash: `${addon}.source-hash`,
        checksum: `${addon}.sha256`,
        expectedSourceStamp: manifest.sourceStamp
      })).toBe(true)
      writeFileSync(manifestPath, JSON.stringify({
        format: 1,
        target: 'darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
        electronVersion: '43.2.0',
        sourceStamp,
        artifactSha256: 'd'.repeat(64),
        machCanonicalSha256: canonicalSha256,
        generation: 'generation-c',
        addon: 'singz-capture.node'
      }))
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        expectedTargets: 'darwin-arm64',
        electronVersion: '43.2.0',
        verifyBinary: false,
        canonicalMacDigest: () => canonicalSha256
      })).toThrow('incomplete or corrupt')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts changed macOS signature bytes only through the explicit signed package mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-signed-package-'))
    try {
      const addon = join(dir, 'singz-capture.node')
      const original = Buffer.from('unsigned mach-o fixture')
      const sourceStamp = '9'.repeat(40)
      const artifactSha256 = createHash('sha256').update(original).digest('hex')
      const canonicalSha256 = '4'.repeat(64)
      writeFileSync(addon, Buffer.from('same binary after signing changed its bytes'))
      writeFileSync(`${addon}.source-hash`, sourceStamp)
      writeFileSync(`${addon}.sha256`, artifactSha256)
      writeFileSync(join(dir, 'singz-capture.manifest.json'), JSON.stringify({
        format: 1,
        target: 'darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
        electronVersion: '43.2.0',
        sourceStamp,
        artifactSha256,
        machCanonicalSha256: canonicalSha256,
        generation: 'signed-fixture',
        addon: 'singz-capture.node'
      }))
      const options = {
        expectedTargets: 'darwin-arm64',
        electronVersion: '43.2.0',
        verifyBinary: false,
        hostPlatform: 'darwin',
        canonicalMacDigest: () => canonicalSha256
      }
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        verifySignedMac: () => true
      })).toThrow('incomplete or corrupt')
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        allowSignedMacMutation: true,
        verifySignedMac: () => false
      })).toThrow('incomplete or corrupt')
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        allowSignedMacMutation: true,
        hostPlatform: 'win32',
        verifySignedMac: () => true
      })).toThrow('incomplete or corrupt')
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        allowSignedMacMutation: true,
        verifySignedMac: () => true
      })).not.toThrow()
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        allowSignedMacMutation: true,
        canonicalMacDigest: () => '3'.repeat(64),
        verifySignedMac: () => true
      })).toThrow('canonical Mach-O digest mismatch')
      writeFileSync(`${addon}.sha256`, '8'.repeat(64))
      expect(() => artifacts.verifyCaptureSnapshot(dir, {
        ...options,
        allowSignedMacMutation: true,
        verifySignedMac: () => true
      })).toThrow('incomplete or corrupt')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restores the last good package snapshot if installation fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'singz-capture-snapshot-swap-'))
    try {
      const destination = join(dir, 'darwin-arm64')
      mkdirSync(destination)
      writeFileSync(join(destination, 'known-good'), 'preserve me')
      expect(() => artifacts.replacePathPreserving(join(dir, 'missing-staging'), destination)).toThrow()
      expect(readFileSync(join(destination, 'known-good'), 'utf8')).toBe('preserve me')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defers ad-hoc signing until the universal app has been merged', () => {
    const hook = read('scripts/afterPack.cjs')
    expect(hook).toContain('/-universal-(?:x64|arm64)-temp$/')
    expect(hook.indexOf('universal intermediate')).toBeLessThan(
      hook.indexOf("execFileSync('/usr/bin/codesign'")
    )
    expect(read('src/main/capture.ts')).toContain("spawnSync('/usr/bin/codesign'")
    expect(read('scripts/capture-artifact.cjs')).toContain("'/usr/bin/codesign'")
    expect(hook).toContain('materializeLinkedEngines(candidate.engines)')
    expect(hook).toContain('const layout = verifyCopiedCapture(context)')
    expect(hook.indexOf('materializeLinkedEngines(candidate.engines)')).toBeLessThan(
      hook.indexOf('verifyCopiedCapture(context)')
    )
    expect(hook.indexOf('verifyCopiedCapture(context)')).toBeLessThan(
      hook.indexOf('layout.universalIntermediate')
    )
    expect(hook).not.toContain('process.env.CSC_')
  })

  it('verifies the artifact electron-builder actually copied before afterPack returns', () => {
    const sourceStamp = '7'.repeat(40)
    const seen: Array<{ root: string; target: string }> = []
    const common = {
      sourceStamp,
      electronVersion: '43.2.0',
      verifySnapshot: (snapshotRoot: string, options: { expectedTargets: string }) => {
        seen.push({ root: snapshotRoot, target: options.expectedTargets })
      }
    }
    afterPack.verifyCopiedCapture({
      electronPlatformName: 'darwin',
      arch: 3,
      appOutDir: '/package/mac-arm64',
      packager: { appInfo: { productFilename: 'SingZ' } }
    }, common)
    afterPack.verifyCopiedCapture({
      electronPlatformName: 'win32',
      arch: 1,
      appOutDir: 'C:\\package\\win-unpacked',
      packager: { appInfo: { productFilename: 'SingZ' } }
    }, common)
    expect(seen).toEqual([
      {
        root: join('/package/mac-arm64', 'SingZ.app', 'Contents', 'Resources', 'engines'),
        target: 'darwin-arm64'
      },
      {
        root: join('C:\\package\\win-unpacked', 'resources', 'engines'),
        target: 'win32-x64'
      }
    ])
    expect(() => afterPack.verifyCopiedCapture({
      electronPlatformName: 'darwin',
      arch: 3,
      appOutDir: '/package/stale',
      packager: { appInfo: { productFilename: 'SingZ' } }
    }, {
      ...common,
      verifySnapshot: () => { throw new Error('stale copied fixture') }
    })).toThrow('stale copied fixture')
  })

  it.skipIf(process.platform === 'win32')(
    'materializes worktree-linked engines before signing the app bundle',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'singz-linked-engine-'))
      try {
        const source = join(dir, 'source-engine')
        const engines = join(dir, 'engines')
        mkdirSync(engines)
        writeFileSync(source, 'engine bytes')
        symlinkSync(source, join(engines, 'llama-server'))
        afterPack.materializeLinkedEngines(engines)
        const copied = join(engines, 'llama-server')
        expect(lstatSync(copied).isSymbolicLink()).toBe(false)
        expect(readFileSync(copied, 'utf8')).toBe('engine bytes')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it('keeps producer CMake state under this checkout for compiler-cache reuse', () => {
    for (const path of [
      'scripts/build-analyze-host.sh',
      'scripts/run-core-host-tests.sh',
      'scripts/vendor-analyze.sh'
    ]) {
      const script = read(path)
      expect(script).toContain('$ROOT/build/native/')
      expect(script).not.toContain('CHECKOUT_KEY=')
      expect(script).not.toContain('$(basename "$ROOT")')
    }
  })

  it('keeps portable graph parsing and detector work behind checked lazy boundaries', () => {
    const app = read('src/renderer/src/App.tsx')
    const transport = read('src/renderer/src/components/Transport.tsx')
    const split = read('scripts/check-renderer-split.mjs')
    expect(app).toContain("import('./audio/desktop-project-graph')")
    expect(app).toContain("import('./audio/analysis')")
    expect(app).not.toMatch(/^import .*desktop-project-graph/m)
    expect(transport).toContain("from '../audio/analysis-contract'")
    expect(split).toContain('/^desktop-project-graph-[\\w-]+\\.js$/')
    expect(split).toContain('/^analysis-[\\w-]+\\.js$/')
    expect(split).toContain("entrySource.includes('invalid-node-id')")
    expect(split).toContain('...projectGraphChunks')
    expect(split).toContain('...analysisChunks')
  })
})
