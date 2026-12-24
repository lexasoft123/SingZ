"""Shared song-download payload contract for the GPUI packagers."""

import os
from pathlib import Path


HELPERS = ('singz-gpui-torrent', 'singz-gpui-site')
NOTICES = ('libtorrent.txt', 'boost.txt', 'openssl.txt', 'mozilla-ca.txt')
NOTICE_DIR = Path('torrent-notices')
TEST_HOOKS = {
    'singz-gpui-torrent': b'test-connect',
    'singz-gpui-site': b'--test-origin',
}


def present(runtime: Path, suffix: str) -> bool:
    return os.path.lexists(runtime / NOTICE_DIR) or any(
        os.path.lexists(runtime / (name + suffix)) for name in HELPERS)


def reject_test_hooks(path: Path, helper: str) -> None:
    # These protocol and CLI capabilities are compiled out of release builds.
    # Inspect the bytes without executing the supplied helper.
    if TEST_HOOKS[helper] in path.read_bytes():
        raise ValueError(f'Refusing test-hooks downloads helper: {path}')
