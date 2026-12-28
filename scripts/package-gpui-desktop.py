#!/usr/bin/env python3
"""Package already-built native Windows/Linux runtimes without running them."""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import runpy
import stat
import subprocess
import struct
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
EXECUTABLES = ('singz-gpui-player', 'singz-gpui-audio', 'singz-analyze')
SAMPLES = tuple(f'{sound}-C{octave}.mp3' for sound in ('piano', 'electric', 'guitar') for octave in range(2, 7)) + ('LICENSE.md', 'loudness-calibration.json')
FONT_LICENSES = ('Bricolage-OFL.txt', 'MartianMono-OFL.txt')
GPUI_NOTICES = ('NOTICE', 'THIRD-PARTY-NOTICES.txt')
DOWNLOADS = runpy.run_path(str(ROOT / 'scripts/gpui-downloads-payload.py'))


class PackageError(RuntimeError):
    pass

UI_TESTS_MARKER = b'SINGZ_GPUI_UI_TESTS_BUILD_MARKER'

def require_fresh_vendor(root: Path) -> None:
    """Refuse to package from a stale or hand-edited GPUI vendor tree (never downloads)."""
    check = subprocess.run([sys.executable, str(root / 'scripts/gpui-vendor.py'), '--check'], capture_output=True, text=True)
    if check.returncode != 0:
        raise PackageError('GPUI vendor check failed: ' + (check.stderr.strip() or check.stdout.strip()))


def gpui_notice_inputs(root: Path) -> dict[Path, str]:
    """Select the mandatory offline notice inputs and their reviewed digests."""
    player = root / 'experiments/gpui-player'
    patches = player / 'vendor-patches'
    receipt = patches / 'notice-receipt.json'
    ordinary(patches, True)
    ordinary(receipt)
    try:
        pins = json.loads(receipt.read_text(encoding='utf-8'))
    except ValueError as error:
        raise PackageError(f'Invalid GPUI notice receipt: {receipt}') from error
    if not isinstance(pins, dict) or set(pins) != {'cargoLockSha256', 'vendorLockSha256', 'files'}:
        raise PackageError(f'Invalid GPUI notice receipt: {receipt}')
    for key, lock in (('cargoLockSha256', player / 'Cargo.lock'), ('vendorLockSha256', patches / 'vendor.lock')):
        ordinary(lock)
        digest = hashlib.sha256(lock.read_bytes().replace(b'\r\n', b'\n')).hexdigest()
        if digest != pins[key]:
            raise PackageError(f'GPUI notice review is stale for {lock.name}; update the audit and notice receipt')
    files = pins['files']
    if not isinstance(files, dict) or set(files) != set(GPUI_NOTICES):
        raise PackageError(f'Invalid GPUI notice inventory: {receipt}')
    for name in GPUI_NOTICES:
        digest = files[name]
        if not isinstance(digest, str) or len(digest) != 64 or any(c not in '0123456789abcdef' for c in digest):
            raise PackageError(f'Invalid GPUI notice digest for {name}: {receipt}')
    return {patches / name: files[name] for name in GPUI_NOTICES}


def validate_runtime_profile(runtime: Path, allow_debug: bool) -> None:
    profile = runtime.resolve().name
    if profile == 'release' or (profile == 'debug' and allow_debug):
        return
    if profile == 'debug':
        raise PackageError('Refusing debug profile; pass --allow-debug only for local qualification')
    raise PackageError('Cannot determine build profile from runtime path; expected target/release or target/debug')

def reject_ui_tests_binary(path: Path) -> None:
    try:
        names = json.loads((ROOT / 'tests/shared/gpui-gated-env-names.json').read_text(encoding='utf-8'))
        if (not isinstance(names, list) or not names or
                any(not isinstance(name, str) or not name.startswith('SINGZ_') or
                    len(name) <= len('SINGZ_') or
                    any(c not in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_' for c in name)
                    for name in names) or names != sorted(set(names))):
            raise ValueError('invalid gated environment name list')
    except (OSError, ValueError, TypeError) as error:
        raise PackageError(f'Cannot load gated environment name list: {error}') from error
    binary = path.read_bytes()
    if UI_TESTS_MARKER in binary:
        raise PackageError(f'Refusing ui-tests binary: {path}')
    for name in names:
        if name.encode('ascii') in binary:
            raise PackageError(f'Refusing binary containing gated environment name {name}: {path}')


def native_build_info(path: Path | None, executable: Path, platform: str, required: bool) -> dict | None:
    """Validate supplied CLI metadata against copied, unsigned UI bytes; never execute it.

    This binds a caller-supplied report, not an attestation of its provenance.
    Only the closed safe schema is retained in the package manifest.
    """
    if path is None:
        if required:
            raise PackageError('--require-drive-config requires --build-info-file')
        return None
    ordinary(path)
    try:
        if path.stat().st_size > 16384:
            raise ValueError('oversized')
        info = json.loads(path.read_text(encoding='utf-8'))
        expected = {'schema', 'runtime', 'nodeRuntime', 'applicationVersion', 'crateVersion', 'os', 'arch', 'executableSha256', 'drive'}
        if not isinstance(info, dict) or set(info) != expected:
            raise ValueError('schema')
        if type(info['schema']) is not int or info['schema'] != 1 or info['runtime'] != 'rust-gpui' or info['nodeRuntime'] is not False:
            raise ValueError('runtime')
        if info['os'] != platform or info['arch'] not in ('x86_64', 'aarch64'):
            raise ValueError('target')
        for field in ('applicationVersion', 'crateVersion'):
            value = info[field]
            if not isinstance(value, str) or not 0 < len(value) <= 64 or any(c not in '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.+-' for c in value):
                raise ValueError('version')
        digest = info['executableSha256']
        if not isinstance(digest, str) or len(digest) != 64 or any(c not in '0123456789abcdef' for c in digest):
            raise ValueError('digest')
        drive = info['drive']
        if not isinstance(drive, dict) or set(drive) != {'configured', 'source', 'status'} or type(drive['configured']) is not bool:
            raise ValueError('drive')
        if drive['source'] not in ('canonical-json', 'legacy-typescript', 'none', 'unknown') or drive['status'] not in ('configured', 'missing', 'unreadable', 'malformed', 'invalid'):
            raise ValueError('labels')
        if drive['configured'] != (drive['status'] == 'configured') or (drive['configured'] and drive['source'] not in ('canonical-json', 'legacy-typescript')):
            raise ValueError('configuration')
    except (ValueError, TypeError, KeyError, UnicodeError):
        raise PackageError('Invalid safe native build-info document') from None
    if hashlib.sha256(executable.read_bytes()).hexdigest() != digest:
        raise PackageError('Native build-info executable hash does not match copied UI executable')
    if required and not drive['configured']:
        raise PackageError('Required baked Drive application configuration is unavailable')
    return info


def reject_node_runtime_path(relative: Path) -> None:
    """Reject actual runtime/addon names, not arbitrary JS documentation/DLLs."""
    parts = [part.casefold() for part in relative.parts]
    name = parts[-1] if parts else ''
    runtime_directories = {'node_modules', 'electron.app', 'electron.framework', 'electron framework.framework'}
    runtimes = {'node', 'node.exe', 'nodejs', 'nodejs.exe', 'node.dll', 'libnode.dll',
                'electron', 'electron.exe', 'electron.dll', 'electron framework',
                'electron helper', 'electron helper (gpu)', 'electron helper (renderer)',
                'electron helper (plugin)', 'libnode.so', 'libnode.dylib'}
    versioned_so = name.startswith('libnode.so.') and all(part.isdigit() for part in name[len('libnode.so.'):].split('.'))
    versioned_dylib = name.startswith('libnode.') and name.endswith('.dylib') and all(part.isdigit() for part in name[len('libnode.'):-len('.dylib')].split('.'))
    if (any(part in runtime_directories for part in parts) or name.endswith('.node')
            or name in runtimes or versioned_so or versioned_dylib):
        raise PackageError(f'Node/Electron runtime or addon is not a native-only payload: {relative}; provide a pure-native engine payload')


def require_native_payload(directory: Path) -> None:
    for path in directory.rglob('*'):
        reject_node_runtime_path(path.relative_to(directory))


def ordinary(path: Path, directory: bool = False) -> os.stat_result:
    try:
        meta = path.lstat()
    except OSError as error:
        raise PackageError(f'Missing required payload: {path}') from error
    if not (stat.S_ISDIR(meta.st_mode) if directory else stat.S_ISREG(meta.st_mode)):
        raise PackageError(f'Payload must be an ordinary {"directory" if directory else "file"}, without links: {path}')
    return meta


def identity(meta: os.stat_result) -> dict:
    return {'device': meta.st_dev, 'inode': meta.st_ino, 'bytes': meta.st_size,
            'mtimeNs': meta.st_mtime_ns, 'ctimeNs': meta.st_ctime_ns}


def same_source_identity(path_meta: os.stat_result, opened_meta: os.stat_result, *, windows: bool | None = None) -> bool:
    # Dell/Python 3.12 exposes creation time via path lstat().st_ctime_ns but
    # change time via fstat().st_ctime_ns. Compare only common fields across
    # APIs on Windows, retaining full ctime checks within each API below.
    expected, opened = identity(path_meta), identity(opened_meta)
    is_windows = os.name == 'nt' if windows is None else windows
    if is_windows:
        return all(expected[key] == opened[key] for key in ('device', 'inode', 'bytes', 'mtimeNs'))
    return expected == opened


def binary(path: Path, platform: str, *, dll: bool = False) -> str:
    """Minimum native header/section bounds, not a dependency or loader check."""
    size = path.stat().st_size
    with path.open('rb') as stream:
        header = stream.read(64)
        if platform == 'windows':
            if len(header) != 64 or header[:2] != b'MZ':
                raise PackageError(f'Expected Windows PE executable: {path}')
            offset = struct.unpack_from('<I', header, 60)[0]
            if not 64 <= offset <= min(size - 24, 1024 * 1024):
                raise PackageError(f'Invalid PE header offset: {path}')
            stream.seek(offset)
            coff = stream.read(24)
            machine, sections = struct.unpack_from('<HH', coff, 4)
            optional_size, flags = struct.unpack_from('<HH', coff, 20)
            architectures = {0x8664: 'x86_64', 0xAA64: 'aarch64'}
            if (coff[:4] != b'PE\0\0' or machine not in architectures or not 0 < sections <= 96
                    or optional_size < 112 or not flags & 2 or bool(flags & 0x2000) != dll):
                raise PackageError(f'Unsupported PE architecture/type/header: {path}')
            if offset + 24 + optional_size + sections * 40 > size:
                raise PackageError(f'Truncated PE headers: {path}')
            optional = stream.read(optional_size)
            headers_size = struct.unpack_from('<I', optional, 60)[0]
            if (struct.unpack_from('<H', optional)[0] != 0x20B
                    or not offset + 24 + optional_size + sections * 40 <= headers_size <= size
                    or (not dll and struct.unpack_from('<I', optional, 16)[0] == 0)):
                raise PackageError(f'Invalid PE optional header: {path}')
            for _ in range(sections):
                section = stream.read(40)
                raw_size, raw_offset = struct.unpack_from('<II', section, 16)
                if raw_size and (raw_offset < headers_size or raw_offset + raw_size > size):
                    raise PackageError(f'Truncated PE section: {path}')
            return architectures[machine]
        if (len(header) != 64 or header[:7] != b'\x7fELF\x02\x01\x01'
                or header[7] not in (0, 3)
                or struct.unpack_from('<I', header, 20)[0] != 1):
            raise PackageError(f'Expected little-endian ELF64 Linux executable: {path}')
        kind, machine = struct.unpack_from('<HH', header, 16)
        entry, phoff = struct.unpack_from('<QQ', header, 24)
        ehsize, phsize, count = struct.unpack_from('<HHH', header, 52)
        architectures = {62: 'x86_64', 183: 'aarch64'}
        if (kind not in ((3,) if dll else (2, 3)) or machine not in architectures or (not dll and not entry) or ehsize != 64
                or phsize != 56 or not 0 < count <= 1024 or phoff < 64
                or phoff + phsize * count > size):
            raise PackageError(f'Unsupported/truncated ELF architecture/type/header: {path}')
        stream.seek(phoff)
        load = False
        for _ in range(count):
            program = stream.read(phsize)
            segment = struct.unpack_from('<I', program)[0]
            start = struct.unpack_from('<Q', program, 8)[0]
            length = struct.unpack_from('<Q', program, 32)[0]
            if start + length > size:
                raise PackageError(f'Truncated ELF segment: {path}')
            load |= segment == 1
        if not load:
            raise PackageError(f'ELF has no loadable segment: {path}')
        return architectures[machine]


def rename_exclusive(source: Path, destination: Path) -> None:
    if os.name == 'nt':
        # Windows os.rename refuses an existing destination; never os.replace.
        os.rename(source, destination)
        return
    library = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        function = library.renamex_np
        function.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        result = function(os.fsencode(source), os.fsencode(destination), 4)  # RENAME_EXCL
    elif sys.platform.startswith('linux'):
        try:
            function = library.renameat2
        except AttributeError as error:
            raise PackageError('Exclusive publication requires Linux renameat2(RENAME_NOREPLACE)') from error
        function.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        result = function(-100, os.fsencode(source), -100, os.fsencode(destination), 1)
    else:
        raise PackageError('Exclusive publication is supported only on Windows, Linux and macOS hosts')
    if result:
        code = ctypes.get_errno()
        raise PackageError(f'Cannot exclusively publish {destination}: {os.strerror(code)}')


def prepare_permissions(payload: Path, destination_parent: Path) -> None:
    """Snapshot authorized parent rights before publication, on Windows only.

    The outer tempfile directory stays private. Protecting each payload DACL
    prevents automatic inheritance from that private staging parent; no ACL is
    edited after the exclusive publish or outside our newly created payload.
    """
    if os.name != 'nt':
        return
    _snapshot_windows_parent_dacl(payload, destination_parent)


def _snapshot_windows_parent_dacl(payload: Path, destination_parent: Path) -> None:
    from ctypes import wintypes
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    pointer = ctypes.c_void_p
    get_security = advapi.GetNamedSecurityInfoW
    get_security.argtypes = [wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD,
                            ctypes.POINTER(pointer), ctypes.POINTER(pointer),
                            ctypes.POINTER(pointer), ctypes.POINTER(pointer), ctypes.POINTER(pointer)]
    get_security.restype = wintypes.DWORD
    set_security = advapi.SetNamedSecurityInfoW
    set_security.argtypes = [wintypes.LPWSTR, ctypes.c_int, wintypes.DWORD,
                            pointer, pointer, pointer, pointer]
    set_security.restype = wintypes.DWORD
    kernel.LocalFree.argtypes = [pointer]
    kernel.LocalFree.restype = pointer
    descriptor, dacl = pointer(), pointer()
    # SE_FILE_OBJECT, DACL_SECURITY_INFORMATION. Ownership/SACLs are untouched.
    code = get_security(str(destination_parent), 1, 4, None, None, ctypes.byref(dacl), None, ctypes.byref(descriptor))
    if code:
        raise PackageError(f'Cannot read destination parent DACL ({code}): {destination_parent}')
    try:
        if not dacl:
            raise PackageError('Destination parent has a NULL DACL; refusing to create unrestricted payload permissions')
        # Copy the actual parent-authorized DACL, including limited RX users.
        # DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION.
        for path in [payload, *sorted(payload.rglob('*'))]:
            ordinary(path, path.is_dir())
            code = set_security(str(path), 1, 4 | 0x80000000, None, None, dacl, None)
            if code:
                raise PackageError(f'Cannot snapshot destination parent DACL ({code}): {path}')
    finally:
        if descriptor:
            kernel.LocalFree(descriptor)


def copy_selected(source: Path, destination: Path, selection: str, *, executable: bool = False) -> dict:
    before = ordinary(source)
    if not before.st_size:
        raise PackageError(f'Empty required payload: {source}')
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    # O_NOFOLLOW also fences replacement after the initial path inspection on
    # POSIX; the opened identity and final path are checked on every host.
    fd = os.open(source, os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(fd, 'rb') as reader, destination.open('xb') as writer:
        opened = os.fstat(reader.fileno())
        if not same_source_identity(before, opened):
            raise PackageError(f'Payload changed while opening: {source}')
        for chunk in iter(lambda: reader.read(1024 * 1024), b''):
            writer.write(chunk)
            digest.update(chunk)
        writer.flush()
        os.fsync(writer.fileno())
        if identity(os.fstat(reader.fileno())) != identity(opened) or identity(ordinary(source)) != identity(before):
            raise PackageError(f'Payload changed while copying: {source}')
    destination.chmod(0o755 if executable else 0o644)
    return {'selection': selection, 'path': str(source.resolve()), 'identity': identity(before), 'openedIdentity': identity(opened), 'sha256': digest.hexdigest()}


def codec_payload(runtime: Path, platform: str) -> tuple[list[tuple[Path, Path, str, bool]], dict | None, dict]:
    """Validate the stager's immutable codec receipt, never discover SDK files."""
    directory = runtime / 'ffmpeg'
    if not os.path.lexists(directory):
        # Adjacent codec DLLs without their compliance/provenance are incomplete.
        if platform == 'windows' and any((runtime / name).exists() for name in ('avcodec-62.dll', 'avformat-62.dll', 'avutil-60.dll', 'swresample-6.dll')):
            raise PackageError('Adjacent FFmpeg DLLs require ffmpeg codec receipt and compliance')
        return [], None, {}
    ordinary(directory, True)
    receipt_path = directory / 'codec-runtime-manifest.json'
    ordinary(receipt_path)
    if not 0 < receipt_path.stat().st_size <= 1024 * 1024:
        raise PackageError('Codec runtime receipt exceeds its bounded size')
    receipt_bytes = receipt_path.read_bytes()
    receipt = json.loads(receipt_bytes)
    profile = json.loads((ROOT / 'third_party/ffmpeg-codec/profile.json').read_text(encoding='utf-8'))
    targets = {'windows': ('win32-x64',), 'linux': ('linux-x64',), 'macos': ('darwin-arm64', 'darwin-x64')}
    if not isinstance(receipt, dict) or receipt.get('target') not in targets[platform] or receipt.get('source') != profile['source']:
        raise PackageError('Codec runtime target/source differs from pinned profile')
    windows = platform == 'windows'
    file_base = receipt.get('fileBase', 'codec-directory')
    if file_base != ('runtime-root' if windows else 'codec-directory'):
        raise PackageError('Codec runtime receipt has an incompatible file base')
    names = {component: (f'{component}-{major}.dll' if windows else f'lib{component}.{major}.dylib' if platform == 'macos' else f'lib{component}.so.{major}')
             for component, major in profile['abiMajors'].items()}
    libraries = receipt.get('libraries')
    if not isinstance(libraries, list) or len(libraries) != 4:
        raise PackageError('Codec runtime must describe exactly four shared libraries')
    indexed_libraries = {}
    for library in libraries:
        if not isinstance(library, dict) or library.get('component') not in names or library['component'] in indexed_libraries:
            raise PackageError('Duplicate/unknown codec library component')
        component = library['component']
        if library.get('runtimeName') != names[component]:
            raise PackageError('Codec runtime library does not match pinned ABI name')
        indexed_libraries[component] = library
    prefix = 'ffmpeg/' if windows else ''
    required = {prefix + name for name in ('configuration.txt', 'compliance/profile.json', 'compliance/NOTICE-FFMPEG.md', 'compliance/COPYING.LGPLv2.1-FFMPEG')}
    required.update(names.values())
    rows = receipt.get('files')
    if not isinstance(rows, list) or not 8 <= len(rows) <= 256:
        raise PackageError('Missing/bounded codec runtime inventory required')
    selected, expected, seen = [], {}, set()
    for row in rows:
        name = row.get('path') if isinstance(row, dict) else None
        if not isinstance(name, str) or any(part in ('', '.', '..') for part in name.split('/')) or any(char in name for char in ('\\', ':', '\0')) or PurePosixPath(name).is_absolute():
            raise PackageError('Unsafe codec runtime inventory path')
        if name.casefold() in seen:
            raise PackageError('Duplicate codec runtime inventory path')
        seen.add(name.casefold())
        library = name in names.values()
        if not library and name not in required and not name.startswith(prefix + 'compliance/'):
            raise PackageError(f'Unexpected codec runtime payload: {name}')
        source = (runtime if windows else directory) / name
        relative = Path(name) if windows else Path('ffmpeg') / name
        for parent in source.parents:
            if parent == runtime:
                break
            ordinary(parent, True)
        ordinary(source)
        limit = 256 * 1024 * 1024 if library else 2 * 1024 * 1024
        if not 0 < source.stat().st_size <= limit or row.get('bytes') != source.stat().st_size:
            raise PackageError(f'Invalid codec runtime size: {name}')
        actual = hashlib.sha256(source.read_bytes()).hexdigest()
        if row.get('sha256') != actual:
            raise PackageError(f'Codec runtime inventory bytes changed: {name}')
        expected[relative.as_posix()] = {'bytes': row['bytes'], 'sha256': actual}
        if not (windows and library):
            selected.append((source, relative, 'ffmpeg-library' if library else 'ffmpeg-compliance', library))
    if not {name.casefold() for name in required}.issubset(seen):
        raise PackageError('Missing codec runtime libraries/compliance/configuration')
    for component, library in indexed_libraries.items():
        relative = names[component] if windows else 'ffmpeg/' + names[component]
        if library.get('sha256') != expected[relative]['sha256']:
            raise PackageError('Codec library hash differs from its source receipt')
    actual_metadata = set()
    for path in directory.rglob('*'):
        ordinary(path, path.is_dir())
        if path.is_file() and path != receipt_path:
            actual_metadata.add(('ffmpeg/' if windows else '') + path.relative_to(directory).as_posix())
    expected_metadata = {row['path'] for row in rows if not windows or row['path'].startswith('ffmpeg/')}
    if actual_metadata != expected_metadata:
        raise PackageError('Codec directory differs from its receipt inventory')
    if json.loads((directory / 'compliance/profile.json').read_text(encoding='utf-8')) != profile:
        raise PackageError('Codec compliance profile differs from pinned profile')
    configuration = (directory / 'configuration.txt').read_text(encoding='utf-8')
    if any(flag in configuration for flag in ('--enable-gpl', '--enable-nonfree')) or not all(flag in configuration for flag in ('--enable-shared', '--disable-static')):
        raise PackageError('Codec configuration is not the replaceable shared LGPL profile')
    selected.append((receipt_path, Path('ffmpeg/codec-runtime-manifest.json'), 'ffmpeg-receipt', False))
    receipt_hash = hashlib.sha256(receipt_bytes).hexdigest()
    expected['ffmpeg/codec-runtime-manifest.json'] = {'bytes': len(receipt_bytes), 'sha256': receipt_hash}
    return selected, {'target': receipt['target'], 'source': profile['source'],
                      'receiptSha256': receipt_hash, 'libraryNames': list(names.values()),
                      'receiptScope': 'pre-signing staged inputs; final payload hashes are in package files inventory'}, expected


def readme(platform: str, architecture: str) -> str:
    system = ('Windows on the recorded architecture, a working graphics driver and system audio devices. '
              'Adjacent selected DLLs are included; other OS/runtime DLL prerequisites must already be installed. '
              'Song search uses Microsoft Edge WebView2 Runtime when the download helpers are included.'
              if platform == 'windows' else
              'Linux on the recorded architecture, a working graphical desktop/graphics driver and audio stack. '
              'System shared libraries (including this build\'s graphics/audio/ONNX dependencies) must already be installed. '
              'Only explicitly staged FFmpeg shared libraries in ffmpeg/ are bundled; other system libraries are not discovered or bundled. ')
    return f'''SingZ native desktop portable preview — {platform} / {architecture}

Launch {'singz-gpui-player.exe' if platform == 'windows' else './singz-gpui-player'} from this directory.
Keep the entire folder together when moving it.
No Node/Electron runtime is used. This package does not install services, configure
the operating system, or change audio devices. Normal application preferences and
projects use the application's user configuration/data locations, not this folder.

Prerequisites: {system}
The package has not established a universal minimum OS/libc/runtime version.
Qualify this exact payload on each supported machine before distribution. Header
and architecture inspection is not a dynamic dependency, ABI or loadability check.

The adjacent CREPE tiny pitch model and its notice are included. Embedded UI fonts'
OFL notices and GPUI third-party notices are in licenses/. Training sounds and
calibration retain their license.
When present, ffmpeg/ contains the four replaceable shared codec libraries, pinned
source/build receipt and compliance notices (Windows DLLs remain adjacent to the
executables). Its receipt describes pre-signing inputs; the final package inventory
is authoritative for delivered bytes. This is provenance, not a full codec matrix
qualification. Follow its LGPL notices and corresponding-source/replacement offer.
Model packs are downloaded separately. Lyric and alignment engines are in engines/. Features requiring them need separately installed,
compatible native packs and their own licenses. No missing model is a successful
inference result. Native microphone/OS permissions remain the user's responsibility.

manifest.json records SHA256 of final payload files (excluding manifest.json itself)
and the selected source paths/identities. When assembled on Windows, payload DACLs
snapshot the destination parent's authorized rights before publication; they do
not track later parent ACL changes. ZIP/archive distribution does not export these
machine-specific Windows ACLs: extraction establishes permissions on that machine.
Synthetic packaging tests prove assembly,
not that these applications launched or that audio/inference worked on this OS.
'''


def signing_config(env: dict) -> dict | None:
    pfx, password_file = env.get('SINGZ_SIGN_PFX'), env.get('SINGZ_SIGN_PASSWORD_FILE')
    thumbprint = env.get('SINGZ_SIGN_THUMBPRINT')
    if not any((pfx, password_file, thumbprint)):
        return None
    if bool(pfx) != bool(password_file) or bool(pfx) == bool(thumbprint):
        raise PackageError('Configure either PFX and password file together or a certificate thumbprint')
    timestamp = env.get('SINGZ_SIGN_TIMESTAMP_URL')
    if not timestamp:
        raise PackageError('SINGZ_SIGN_TIMESTAMP_URL is required for signed builds')
    return {'pfx': pfx, 'password_file': password_file, 'thumbprint': thumbprint, 'timestamp': timestamp,
            'tool': env.get('SINGZ_SIGNTOOL', 'signtool.exe')}


def sign_file(path: Path, config: dict, runner=subprocess.run) -> None:
    command = [config['tool'], 'sign', '/fd', 'SHA256', '/tr', config['timestamp'], '/td', 'SHA256']
    if config['pfx']:
        password = Path(config['password_file']).read_text(encoding='utf-8-sig').rstrip('\r\n')
        command += ['/f', config['pfx'], '/p', password]
    else:
        command += ['/sha1', config['thumbprint']]
    command.append(str(path))
    # SignTool output and exceptions may echo its command, including /p.
    try:
        result = runner(command, capture_output=True, text=True)
    except OSError:
        raise PackageError('Could not launch SignTool') from None
    if result.returncode:
        raise PackageError(f'SignTool failed for {path.name} (exit {result.returncode}); output suppressed')


def nsis_literal(value: str) -> str:
    if any(c in value for c in '\r\n"'):
        raise PackageError('Path cannot be represented in the NSIS script')
    return value.replace('$', '$$')


def ordinary_icon() -> Path:
    icon = ROOT / 'build/icon.ico'
    ordinary(icon)
    if icon.read_bytes()[:4] != b'\0\0\1\0':
        raise PackageError('The app icon must be an ordinary .ico file')
    return icon


def build_installer(payload: Path, output: Path, *, runner=subprocess.run, env=None) -> Path:
    env = dict(os.environ if env is None else env)
    config = signing_config(env)
    payload, output = Path(payload).absolute(), Path(output).absolute()
    ordinary(payload, True)
    ordinary(output.parent, True)
    if os.path.lexists(output):
        raise PackageError(f'Installer output already exists: {output}')
    manifest = json.loads((payload / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('platform') != 'windows' or manifest.get('signing') != ('authenticode' if config else 'unsigned'):
        raise PackageError('Installer signing configuration must match its Windows payload')
    paths = [entry['path'] for entry in manifest['files']] + ['manifest.json']
    for required in [*(name + '.exe' for name in EXECUTABLES), 'engines/llama-server.exe', 'engines/crispasr.exe']:
        if required not in paths:
            raise PackageError(f'Installer payload missing {required}')
    recorded = {entry['path']: entry['sha256'] for entry in manifest['files']}
    for source, expected in gpui_notice_inputs(ROOT).items():
        relative = 'licenses/' + source.name
        notice = payload / relative
        ordinary(notice)
        if recorded.get(relative) != expected or hashlib.sha256(notice.read_bytes()).hexdigest() != expected:
            raise PackageError(f'Installer payload has a missing or changed GPUI notice: {relative}')
    for relative in paths:
        p = PurePosixPath(relative)
        if p.is_absolute() or any(part in ('', '.', '..') for part in p.parts):
            raise PackageError('Invalid manifest path')
        ordinary(payload.joinpath(*p.parts))
    dirs = {str(parent) for p in paths for parent in PurePosixPath(p).parents if parent != PurePosixPath('.')}
    with tempfile.TemporaryDirectory(prefix='.singz-installer-', dir=output.parent) as temporary:
        temp = Path(temporary)
        include = temp / 'payload.nsh'
        lines = ['!macro InstallPayload']
        for path in sorted(paths):
            parent = PurePosixPath(path).parent
            suffix = '' if parent == PurePosixPath('.') else '\\' + nsis_literal(str(parent).replace('/', '\\'))
            lines.append('SetOutPath "$INSTDIR' + suffix + '"')
            lines.append('File "' + nsis_literal(str(payload.joinpath(*PurePosixPath(path).parts))) + '"')
        # The original inventory, under a name no update archive carries, so the
        # uninstaller's safe walker can remove this version's files even after
        # updates replaced manifest.json. Nothing is deleted by path here.
        lines.append('SetOutPath "$INSTDIR"')
        lines.append('File "/oname=.singz-original-manifest.json" "' + nsis_literal(str(payload / 'manifest.json')) + '"')
        lines.append('!macroend')
        include.write_text('\n'.join(lines) + '\n', encoding='utf-8-sig')
        staged = temp / 'setup.exe'
        script = ROOT / 'experiments/gpui-player/packaging/windows/singz-native.nsi'
        command = [env.get('SINGZ_MAKENSIS', 'makensis'), '/V2', '/DINCLUDE=' + str(include), '/DOUTPUT=' + str(staged),
                   '/DICON=' + str(ordinary_icon())]
        if config:
            command += ['/DSIGN_PYTHON=' + sys.executable, '/DSIGN_SCRIPT=' + str(Path(__file__).resolve())]
        command.append(str(script))
        try:
            result = runner(command, capture_output=True, text=True, env=env)
        except OSError:
            raise PackageError('Could not launch NSIS makensis') from None
        if result.returncode:
            raise PackageError(f'NSIS compilation failed (exit {result.returncode}); output suppressed')
        ordinary(staged)
        if config:
            sign_file(staged, config, runner)
        # The private staging directory's protected DACL would otherwise travel with the
        # file and lock the installer away from the non-elevated desktop session.
        prepare_permissions(staged, output.parent)
        rename_exclusive(staged, output)
    return output


def assemble(platform: str, runtime: Path, output: Path, *, uikit_dir: Path | None = None,
             publisher=rename_exclusive, require_drive_config: bool = False,
             build_info_file: Path | None = None, engines: Path | None = None,
             signing_env=None, runner=subprocess.run) -> Path:
    if platform not in ('windows', 'linux'):
        raise PackageError('Platform must be windows or linux')
    if platform == 'linux' and os.name != 'posix':
        raise PackageError('Linux packaging requires a POSIX host to preserve executable permission bits')
    runtime, output = Path(runtime).absolute(), Path(output).absolute()
    ordinary(runtime, True)
    suffix = '.exe' if platform == 'windows' else ''
    song_downloads = DOWNLOADS['present'](runtime, suffix)
    if song_downloads:
        if platform != 'windows':
            raise PackageError(f'Song downloads are not supported in {platform} packages; use a runtime without downloads helpers or torrent notices')
        for helper in DOWNLOADS['HELPERS']:
            path = runtime / (helper + suffix)
            if not ordinary(path).st_size:
                raise PackageError(f'Empty downloads helper: {path}')
            try:
                DOWNLOADS['reject_test_hooks'](path, helper)
            except ValueError as error:
                raise PackageError(str(error)) from error
        notice_dir = runtime / DOWNLOADS['NOTICE_DIR']
        ordinary(notice_dir, True)
        for name in DOWNLOADS['WINDOWS_NOTICES']:
            if not ordinary(notice_dir / name).st_size:
                raise PackageError(f'Empty downloads notice: {notice_dir / name}')
    ordinary(output.parent, True)
    output = output.parent.resolve() / output.name
    if os.path.lexists(output):
        raise PackageError(f'Output already exists: {output}')
    uikit = Path(uikit_dir).absolute() if uikit_dir is not None else None
    if uikit is None:
        notices = ROOT / 'experiments/gpui-player/assets'
    else:
        ordinary(uikit, True)
        gpui = uikit / 'gpui' if (uikit / 'gpui').exists() else uikit
        for directory in (gpui, gpui / 'assets', gpui / 'assets/fonts'):
            ordinary(directory, True)
        notices = gpui / 'assets/fonts'
    ordinary(notices, True)
    selected = []
    for executable in EXECUTABLES:
        name = executable + suffix
        if executable == 'singz-gpui-player':
            reject_ui_tests_binary(runtime / name)
        selected.append((runtime / name, Path(name), 'native-executable', True))
    for directory, names in (('pitch', ('crepe-tiny.bin', 'torchcrepe-LICENSE.txt')), ('training-sounds', SAMPLES)):
        ordinary(runtime / directory, True)
        for name in names:
            selected.append((runtime / directory / name, Path(directory) / name, 'runtime-asset', False))
    for name in FONT_LICENSES:
        selected.append((notices / name, Path('licenses') / name, 'embedded-font-notice', False))
    gpui_notices = gpui_notice_inputs(ROOT)
    for source in gpui_notices:
        selected.append((source, Path('licenses') / source.name, 'gpui-notice', False))
    if platform == 'windows':
        if song_downloads:
            for helper in DOWNLOADS['HELPERS']:
                selected.append((runtime / (helper + suffix), Path(helper + suffix), 'native-executable', True))
            for name in DOWNLOADS['WINDOWS_NOTICES']:
                relative = DOWNLOADS['NOTICE_DIR'] / name
                selected.append((runtime / relative, relative, 'download-helper-notice', False))
        for path in sorted(runtime.iterdir()):
            if path.suffix.lower() == '.dll':
                stem = path.name.split('.', 1)[0].upper()
                reserved = {'CON', 'PRN', 'AUX', 'NUL'} | {f'{prefix}{number}' for prefix in ('COM', 'LPT') for number in range(1, 10)}
                if stem in reserved or any(ord(char) < 32 or char in '<>:"/\\|?*' for char in path.name):
                    raise PackageError(f'Invalid Windows DLL filename: {path.name}')
                selected.append((path, Path(path.name), 'adjacent-dll', False))
    if engines is not None:
        engines = Path(engines).absolute()
        ordinary(engines, True)
        for engine in ('llama-server', 'crispasr'):
            source = engines / (engine + suffix)
            ordinary(source)
            selected.append((source, Path('engines') / source.name, 'engine', True))
    codec_selected, codec_runtime, codec_expected = codec_payload(runtime, platform)
    selected.extend(codec_selected)
    # Avoid case-folded collisions on Windows even when assembly runs on Linux.
    for _, relative, _, _ in selected:
        reject_node_runtime_path(relative)
    targets = [relative.as_posix().casefold() for _, relative, _, _ in selected]
    if len(set(targets)) != len(targets):
        raise PackageError('Payload contains case-insensitive path collisions')
    with tempfile.TemporaryDirectory(prefix='.singz-desktop-package-', dir=output.parent) as temporary:
        payload = Path(temporary) / 'payload'
        payload.mkdir()
        sources, binaries = [], []
        architecture = None
        for source, relative, selection, executable in selected:
            record = copy_selected(source, payload / relative, selection, executable=executable and platform == 'linux')
            sources.append({'payloadPath': relative.as_posix(), **record})
            if selection == 'gpui-notice' and record['sha256'] != gpui_notices[source]:
                raise PackageError(f'GPUI notice does not match the reviewed bytes: {source}')
            expected = codec_expected.get(relative.as_posix())
            if expected is not None and (record['sha256'] != expected['sha256'] or record['identity']['bytes'] != expected['bytes']):
                raise PackageError(f'Codec input changed after selection: {relative}')
            if executable or selection in ('adjacent-dll', 'ffmpeg-library'):
                found = binary(payload / relative, platform, dll=selection in ('adjacent-dll', 'ffmpeg-library'))
                if architecture is not None and architecture != found:
                    raise PackageError(f'Inconsistent binary architecture: {relative} is {found}, expected {architecture}')
                architecture = found
                binaries.append({'path': relative.as_posix(), 'architecture': found, 'kind': 'dll' if selection == 'adjacent-dll' else 'shared-library' if selection == 'ffmpeg-library' else 'executable'})
        require_native_payload(payload)
        build_info = native_build_info(build_info_file, payload / (EXECUTABLES[0] + suffix), platform, require_drive_config)
        if build_info is not None and build_info['arch'] != architecture:
            raise PackageError('Native build-info architecture does not match payload')
        config = signing_config(dict(os.environ if signing_env is None else signing_env)) if platform == 'windows' else None
        if platform == 'windows':
            if config is None:
                print('Warning: Windows payload is unsigned; no Authenticode certificate configured.', file=sys.stderr)
            else:
                def signing_order(item):
                    path = item['path']
                    return (0 if path.lower().endswith('.dll') else 1 if path.startswith('engines/') else 3 if path == 'singz-gpui-player.exe' else 2, path)
                for item in sorted(binaries, key=signing_order):
                    sign_file(payload / item['path'], config, runner)
        (payload / 'README.txt').write_text(readme(platform, architecture), encoding='utf-8')
        files = [{'path': path.relative_to(payload).as_posix(), 'bytes': path.stat().st_size,
                  'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'mode': stat.S_IMODE(path.stat().st_mode)}
                 for path in sorted(payload.rglob('*')) if path.is_file()]
        manifest = {'schema': 1, 'signing': ('authenticode' if config else 'unsigned') if platform == 'windows' else 'not-applicable', 'nativeBuildInfo': build_info, 'driveConfigRequired': require_drive_config, 'platform': platform, 'architecture': architecture,
                    'runtimeSelection': str(runtime.resolve()), 'uikitSelection': str((uikit or notices).resolve()),
                    'binaries': binaries, 'sources': sources, 'files': files, 'codecRuntime': codec_runtime,
                    'optionalFeatures': {'songDownloads': song_downloads},
                    'inventoryExcludes': ['manifest.json'],
                    'windowsAclPolicy': 'destination-parent-DACL-snapshot-before-publication' if os.name == 'nt' else 'not-applicable-on-assembly-host',
                    'archiveAclPolicy': 'machine-specific Windows ACLs are not exported by ZIP distribution',
                    'qualification': 'assembly-only; not launched or dependency-qualified'}
        (payload / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        prepare_permissions(payload, output.parent)
        # Rename is the only publication operation. A racing foreign destination
        # remains untouched; TemporaryDirectory cleans only our private staging.
        publisher(payload, output)
    return output / 'manifest.json'


def main() -> None:
    if len(sys.argv) == 3 and sys.argv[1] == '--sign-uninstaller':
        try:
            config = signing_config(dict(os.environ))
            if config is None:
                raise PackageError('Uninstaller signing requires a certificate')
            sign_file(Path(sys.argv[2]), config)
        except (PackageError, OSError, ValueError) as error:
            sys.exit(f'Uninstaller signing failed: {error}')
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--platform', choices=('windows', 'linux'), required=True)
    parser.add_argument('--runtime-dir', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True, help='Fresh, nonexistent portable-folder destination')
    parser.add_argument('--engines-dir', type=Path, required=True, help='Directory containing llama-server and crispasr for the target')
    parser.add_argument('--uikit-dir', type=Path, help='Existing singz-ui repository or gpui crate root; fonts are already embedded')
    parser.add_argument('--require-drive-config', action='store_true', help='Require configured baked Drive metadata bound to the unsigned source UI hash')
    parser.add_argument('--build-info-file', type=Path, help='Safe JSON previously emitted by the source UI --native-build-info; assembler never runs it')
    parser.add_argument('--allow-debug', action='store_true', help='Allow packaging a target/debug build for local qualification')
    parser.add_argument('--installer', type=Path, help='Also create an NSIS installer at this fresh path (Windows host only)')
    args = parser.parse_args()
    try:
        if args.installer and (args.platform != 'windows' or os.name != 'nt'):
            raise PackageError('Installer builds require a Windows host and --platform windows')
        require_fresh_vendor(ROOT)
        validate_runtime_profile(args.runtime_dir, args.allow_debug)
        manifest = assemble(args.platform, args.runtime_dir, args.output_dir, uikit_dir=args.uikit_dir, engines=args.engines_dir, require_drive_config=args.require_drive_config, build_info_file=args.build_info_file)
        if args.installer:
            build_installer(args.output_dir, args.installer)
    except (PackageError, OSError, ValueError) as error:
        parser.exit(1, f'Packaging failed: {error}\n')
    print(manifest)


if __name__ == '__main__':
    main()
