const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { join, resolve } = require('node:path')
const { test } = require('node:test')

const python = process.platform === 'win32' ? 'python' : 'python3'
const producer = resolve(__dirname, '../../scripts/build-gpui-torrent.py')
const vendor = resolve(__dirname, '../../scripts/vendor-torrent.py')

function invoke(args) {
  const result = spawnSync(python, args, { encoding: 'utf8', timeout: 15_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test('GPUI Windows plan builds both native helpers with the static CRT', () => {
  const plan = JSON.parse(invoke([producer, '--target', 'win32-x64', '--print-plan']))
  assert.equal(plan.binary, 'singz-gpui-torrent.exe')
  assert.equal(plan.tests, false)
  assert.equal(plan.sdkDir, join(resolve(__dirname, '../..'), 'vendor/torrent/win32-x64-static-crt'))
  for (const setting of [
    '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded', '-DCMAKE_POLICY_DEFAULT_CMP0091=NEW',
    '-DOPENSSL_MSVC_STATIC_RT=ON', '-DOPENSSL_USE_STATIC_LIBS=ON',
    '-DSINGZ_TORRENT_GPUI_HELPER=ON', '-DSINGZ_TORRENT_TESTS=OFF', '-DSINGZ_TORRENT_NODE_INCLUDE=',
    '-DSINGZ_TORRENT_GPUI_SITE=ON', '-DSINGZ_SITE_TEST_HOOKS=OFF',
  ]) {
    assert.ok(plan.configure.includes(setting), setting)
  }
  assert.deepEqual(plan.build.slice(-5), ['--parallel', '4', '--target', 'singz-gpui-torrent', 'singz-gpui-site'])
  assert.ok(plan.notices.includes('webview2-license.txt'))
  assert.ok(plan.notices.includes('webview2-notice.txt'))
})

test('the Windows vendor configures libtorrent and the core for the same CRT', () => {
  const code = String.raw`
import json, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch

sdk = runpy.run_path(sys.argv[1])
build = sdk["build"]
calls = []
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    engine = root / "native/torrent/torrent_engine.cpp"
    engine.parent.mkdir(parents=True)
    engine.write_bytes(b"fixture source fingerprint")
    for package, notice in [("libtorrent", "LICENSE"), ("boost", "LICENSE_1_0.txt"),
                            ("openssl", "LICENSE.txt"), ("third_party/torrent", "README.md")]:
        directory = root / package
        directory.mkdir(parents=True)
        (directory / notice).write_text("fixture notice")
    with patch.object(sdk["platform"], "system", return_value="Windows"), patch.dict(
        build.__globals__, {
            "ROOT": root, "source": lambda name: root / name,
            "patch_certificates": lambda path: None, "msvc_environment": lambda env: {},
            "windows_perl_environment": lambda env: {},
            "run": lambda args, *unused, **kwargs: calls.append([str(value) for value in args]),
        }
    ):
        build("win32-x64", 4, windows_static_crt=True)
        build("win32-x64", 4)
    configs = [command for command in calls if command[:2] == ["cmake", "-S"]]
    assert len(configs) == 4, configs
    assert "-Dstatic_runtime=ON" in configs[0]
    assert "-Dstatic_runtime=ON" not in configs[1]
    for command in configs[:2]:
        assert "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded" in command
        assert "-DOPENSSL_MSVC_STATIC_RT=ON" in command
        assert f"-DCMAKE_PREFIX_PATH={root / 'vendor/torrent/win32-x64-static-crt'}" in command
    for command in configs[2:]:
        assert "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded" not in command
        assert "-Dstatic_runtime=ON" not in command
        assert f"-DCMAKE_PREFIX_PATH={root / 'vendor/torrent/win32-x64'}" in command
    ssl = [command for command in calls if len(command) > 2 and command[2] == "VC-WIN64A"]
    assert len(ssl) == 2 and "no-shared" in ssl[0]
    static = json.loads((root / "vendor/torrent/win32-x64-static-crt/manifest.json").read_text())
    default = json.loads((root / "vendor/torrent/win32-x64/manifest.json").read_text())
    assert static["msvcRuntime"] == "MultiThreaded" and "msvcRuntime" not in default
print("CRT variants verified")
`
  assert.match(invoke(['-c', code, vendor]), /CRT variants verified$/)
})

test('producer preserves the four SDK notices and refuses missing notices or a mixed CRT', () => {
  const code = String.raw`
import json, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch

producer = runpy.run_path(sys.argv[1])
build = producer["build_helper"]
plan_for = producer["build_plan"]
sdk_contract = producer["SDK"]
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary).resolve()
    sdk = root / "sdk"
    notices = sdk / "notices"
    notices.mkdir(parents=True)
    source_manifest = {"target": "darwin-arm64", "sources": sdk_contract["SOURCES"],
                       "caSha256": sdk_contract["CA_SHA256"]}
    manifest = sdk / "manifest.json"
    manifest.write_text(json.dumps(source_manifest))
    plan = plan_for("darwin-arm64", 3, output_dir=root / "output")
    plan.update(sdkDir=str(sdk), buildDir=str(root / "build"))
    calls = []

    def run(args, **kwargs):
        calls.append(args)
        if args[1] == "--install":
            prefix = Path(args[args.index("--prefix") + 1])
            (prefix / "bin").mkdir()
            (prefix / "bin" / plan["binary"]).write_bytes(b"native fixture")

    with patch.dict(sdk_contract, {"run": run}):
        try:
            build(plan)
        except RuntimeError as error:
            assert "Missing torrent SDK notice" in str(error)
        else:
            raise AssertionError("built without notices")
        assert not calls
        for notice in plan["notices"]:
            (notices / notice).write_text(notice)
        binary = build(plan)
        assert binary.read_bytes() == b"native fixture"
        assert len(calls) == 3 and "gpui-torrent" in calls[2]
        assert set(plan["notices"]) == {"libtorrent.txt", "boost.txt", "openssl.txt", "mozilla-ca.txt"}
        for notice in plan["notices"]:
            assert (binary.parent / "torrent-notices" / notice).read_text() == notice
        manifest.write_text(json.dumps({**source_manifest, "target": "win32-x64",
                                        "msvcRuntime": "MultiThreadedDLL"}))
        try:
            build({**plan, "target": "win32-x64"})
        except RuntimeError as error:
            assert "pinned target and runtime" in str(error)
        else:
            raise AssertionError("accepted a dynamic CRT SDK")
        assert len(calls) == 3
print("Notice staging verified")
`
  assert.equal(invoke(['-c', code, producer]), 'Notice staging verified')
})
