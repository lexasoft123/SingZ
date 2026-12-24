#!/usr/bin/env python3
"""Build the standalone GPUI torrent helper and stage its pinned SDK notices."""

import argparse
import json
import os
from pathlib import Path
import platform
import runpy
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SDK = runpy.run_path(str(ROOT / "scripts/vendor-torrent.py"))
NOTICES = ("libtorrent.txt", "boost.txt", "openssl.txt", "mozilla-ca.txt")
TARGETS = ("darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64", "linux-x64")


def host_target():
    system = {"Darwin": "darwin", "Linux": "linux", "Windows": "win32"}.get(platform.system())
    arch = {"aarch64": "arm64", "arm64": "arm64", "amd64": "x64",
            "x86_64": "x64"}.get(platform.machine().lower())
    target = f"{system}-{arch}"
    if target not in TARGETS:
        raise RuntimeError("Unsupported host for the GPUI torrent helper")
    return target


def build_plan(target, jobs, tests=False, output_dir=None):
    windows = target == "win32-x64"
    variant = SDK["sdk_variant"](target, windows)
    sdk = ROOT / "vendor/torrent" / variant
    flavor = "tests" if tests else "release"
    build = ROOT / "build/native" / f"gpui-torrent-{target}-{flavor}"
    output = Path(os.path.abspath(output_dir)) if output_dir else build / "output"
    binary = "singz-gpui-torrent.exe" if windows else "singz-gpui-torrent"
    cmake = shutil.which("cmake") or "cmake"
    configure = [
        cmake, "-S", str(ROOT / "native/torrent"), "-B", str(build),
        "-DCMAKE_BUILD_TYPE=Release", f"-DCMAKE_PREFIX_PATH={sdk}",
        f"-DOPENSSL_ROOT_DIR={sdk}", "-DOPENSSL_USE_STATIC_LIBS=ON",
        "-DSINGZ_TORRENT_GPUI_HELPER=ON",
        f"-DSINGZ_TORRENT_TESTS={'ON' if tests else 'OFF'}",
        "-DSINGZ_TORRENT_NODE_INCLUDE=",
    ]
    if target.startswith("darwin-"):
        arch = "arm64" if target.endswith("arm64") else "x86_64"
        configure += [f"-DCMAKE_OSX_ARCHITECTURES={arch}", "-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0"]
    if windows:
        configure += ["-G", "Visual Studio 17 2022", "-A", "x64", *SDK["static_msvc_args"]()]
    compile_command = [cmake, "--build", str(build), "--config", "Release", "--parallel", str(jobs)]
    if not tests:
        compile_command += ["--target", "singz-gpui-torrent"]
    return {
        "target": target, "sdkDir": str(sdk), "buildDir": str(build), "outputDir": str(output),
        "configure": configure, "build": compile_command, "binary": binary,
        "tests": tests, "notices": list(NOTICES),
    }


def require_local(path):
    if path.resolve() != path.absolute():
        raise RuntimeError(f"Refusing a linked build or SDK path: {path}")


def sdk_notices(sdk, target):
    require_local(sdk)
    manifest_path = sdk / "manifest.json"
    require_local(manifest_path)
    if not manifest_path.is_file():
        extra = " --windows-static-crt" if target == "win32-x64" else ""
        raise RuntimeError(f"Missing torrent SDK. Run scripts/vendor-torrent.py {target}{extra}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    sources = {key: list(value) for key, value in SDK["SOURCES"].items()}
    if (not isinstance(manifest, dict) or manifest.get("target") != target
            or manifest.get("sources") != sources
            or manifest.get("caSha256") != SDK["CA_SHA256"]
            or (target == "win32-x64" and manifest.get("msvcRuntime") != "MultiThreaded")):
        raise RuntimeError("Torrent SDK receipt does not match the pinned target and runtime")
    paths = [sdk / "notices" / name for name in NOTICES]
    for path in paths:
        require_local(path)
        if not path.is_file() or path.stat().st_size == 0:
            raise RuntimeError(f"Missing torrent SDK notice: {path.name}")
    return paths


def publish_file(source, destination):
    with tempfile.TemporaryDirectory(prefix=".torrent-output-", dir=destination.parent) as scratch:
        staged = Path(scratch) / destination.name
        shutil.copy2(source, staged)
        staged.replace(destination)


def build_helper(plan):
    target = plan["target"]
    sdk = Path(plan["sdkDir"])
    paths = sdk_notices(sdk, target)
    directory = Path(plan["buildDir"])
    output = Path(plan["outputDir"])
    notices = output / "torrent-notices"
    for path in (directory, output, notices):
        require_local(path)
    environment = SDK["msvc_environment"](os.environ) if target == "win32-x64" else None
    SDK["run"](plan["configure"], env=environment)
    SDK["run"](plan["build"], env=environment)
    output.mkdir(parents=True, exist_ok=True)
    notices.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".torrent-install-", dir=output) as scratch:
        SDK["run"]([plan["configure"][0], "--install", directory, "--config", "Release",
                    "--component", "gpui-torrent", "--prefix", scratch], env=environment)
        for path in paths:
            publish_file(path, notices / path.name)
        destination = output / plan["binary"]
        publish_file(Path(scratch) / "bin" / plan["binary"], destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=TARGETS, help="Override the host target in a printed plan")
    parser.add_argument("--jobs", type=int, choices=range(1, 5), default=4)
    parser.add_argument("--tests", action="store_true", help="Build loopback-only test hooks and fixtures")
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--print-plan", action="store_true", help="Print CMake arguments without running them")
    args = parser.parse_args()
    try:
        target = args.target or host_target()
        plan = build_plan(target, args.jobs, args.tests, args.output_dir)
        if args.print_plan:
            print(json.dumps(plan, indent=2))
        else:
            if target != host_target():
                parser.error("Builds require a matching native host")
            print(build_helper(plan))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"GPUI torrent build failed: {error}\n")


if __name__ == "__main__":
    main()
