"""Shared song-download payload contract for the GPUI packagers."""

import os
from pathlib import Path


HELPERS = ('singz-gpui-torrent', 'singz-gpui-site')
NOTICES = ('libtorrent.txt', 'boost.txt', 'openssl.txt', 'mozilla-ca.txt')
# The Windows site helper links the WebView2 loader, which has its own terms.
WINDOWS_NOTICES = NOTICES + ('webview2-license.txt', 'webview2-notice.txt')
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
    # Windows helpers hold wide string literals, so look for the UTF-16 form too.
    marker, data = TEST_HOOKS[helper], path.read_bytes()
    if marker in data or marker.decode().encode('utf-16-le') in data:
        raise ValueError(f'Refusing test-hooks downloads helper: {path}')
