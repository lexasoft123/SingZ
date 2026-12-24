#!/usr/bin/env python3
"""Build GPUI download helpers and stage their pinned SDK notices."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import runpy
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SDK = runpy.run_path(str(ROOT / "scripts/vendor-torrent.py"))
NOTICES = ("libtorrent.txt", "boost.txt", "openssl.txt", "mozilla-ca.txt")
TARGETS = ("darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64", "linux-x64")
WEBVIEW2_VERSION = "1.0.3537.50"
WEBVIEW2_SHA256 = "5ea526bbd728adda0da4d31219267e96460494a427e4894c4e09d9f320f4b9aa"
WEBVIEW2_FILES = {
    "build/native/include/WebView2.h": "include/WebView2.h",
    "build/native/include/WebView2EnvironmentOptions.h": "include/WebView2EnvironmentOptions.h",
    "build/native/x64/WebView2LoaderStatic.lib": "x64/WebView2LoaderStatic.lib",
    "LICENSE.txt": "webview2-license.txt",
    "NOTICE.txt": "webview2-notice.txt",
}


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
        configure += [
            "-G", "Visual Studio 17 2022", "-A", "x64", *SDK["static_msvc_args"](),
            "-DSINGZ_TORRENT_GPUI_SITE=ON",
            f"-DSINGZ_SITE_TEST_HOOKS={'ON' if tests else 'OFF'}",
            f"-DSINGZ_WEBVIEW2_SDK={build / 'webview2-sdk'}",
        ]
    compile_command = [cmake, "--build", str(build), "--config", "Release", "--parallel", str(jobs)]
    if not tests:
        compile_command += ["--target", "singz-gpui-torrent"]
        if windows:
            compile_command.append("singz-gpui-site")
    return {
        "target": target, "sdkDir": str(sdk), "buildDir": str(build), "outputDir": str(output),
        "configure": configure, "build": compile_command, "binary": binary,
        "tests": tests, "notices": list(NOTICES) + (
            ["webview2-license.txt", "webview2-notice.txt"] if windows else []),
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


def unpack_webview2(directory, archive=None):
    require_local(directory)
    directory.mkdir(parents=True, exist_ok=True)
    if archive is None:
        name = f"microsoft.web.webview2.{WEBVIEW2_VERSION}.nupkg"
        archive = directory / name
        require_local(archive)
        if not archive.exists():
            url = f"https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/{WEBVIEW2_VERSION}/{name}"
            with tempfile.TemporaryDirectory(prefix=".webview2-download-", dir=directory) as scratch:
                download = Path(scratch) / name
                with urllib.request.urlopen(url, timeout=60) as response, download.open("wb") as target:
                    shutil.copyfileobj(response, target)
                verify_webview2(download)
                download.replace(archive)
    verify_webview2(archive)
    with zipfile.ZipFile(archive) as package:
        for member, relative in WEBVIEW2_FILES.items():
            destination = directory / relative
            require_local(destination)
            destination.parent.mkdir(exist_ok=True)
            destination.write_bytes(package.read(member))
    return [directory / name for name in WEBVIEW2_FILES.values() if "/" not in name]


def verify_webview2(archive):
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != WEBVIEW2_SHA256:
            raise RuntimeError("The WebView2 SDK archive does not match the pinned SHA-256")


def build_helper(plan, webview2_archive=None):
    target = plan["target"]
    sdk = Path(plan["sdkDir"])
    paths = sdk_notices(sdk, target)
    directory = Path(plan["buildDir"])
    output = Path(plan["outputDir"])
    notices = output / "torrent-notices"
    for path in (directory, output, notices):
        require_local(path)
    windows = target == "win32-x64"
    if windows:
        paths.extend(unpack_webview2(directory / "webview2-sdk", webview2_archive))
    environment = SDK["msvc_environment"](os.environ) if windows else None
    SDK["run"](plan["configure"], env=environment)
    SDK["run"](plan["build"], env=environment)
    output.mkdir(parents=True, exist_ok=True)
    notices.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".torrent-install-", dir=output) as scratch:
        SDK["run"]([plan["configure"][0], "--install", directory, "--config", "Release",
                    "--component", "gpui-torrent", "--prefix", scratch], env=environment)
        for path in paths:
            publish_file(path, notices / path.name)
        if windows:
            site = "singz-gpui-site.exe"
            publish_file(Path(scratch) / "bin" / site, output / site)
        destination = output / plan["binary"]
        publish_file(Path(scratch) / "bin" / plan["binary"], destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=TARGETS, help="Override the host target in a printed plan")
    parser.add_argument("--jobs", type=int, choices=range(1, 5), default=4)
    parser.add_argument("--tests", action="store_true", help="Build loopback-only test hooks and fixtures")
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--webview2-sdk", type=Path, help="Use a local copy of the pinned Windows SDK archive")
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
            print(build_helper(plan, args.webview2_sdk))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        parser.exit(1, f"GPUI torrent build failed: {error}\n")


if __name__ == "__main__":
    main()
