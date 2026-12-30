#!/usr/bin/env python3
"""Verify the ad hoc hardened WebKit spike against synthetic loopback pages."""

import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path not in ("/set", "/state"):
            self.send_error(404)
            return
        session = "yes" if "bb_session=fixture" in self.headers.get("Cookie", "") else "no"
        body = f'<!doctype html><body data-session="{session}">Loopback fixture</body>'.encode()
        self.send_response(200)
        if self.path == "/set":
            self.send_header("Set-Cookie", "bb_session=fixture; Path=/; Max-Age=120; HttpOnly")
        self.send_header("Content-Security-Policy", "default-src 'none'")
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def snapshot(root):
    """Hash only path listings and mtimes, without reading user databases."""
    digest = hashlib.sha256()
    if not root.exists():
        return "absent"
    for parent, directories, files in os.walk(root, followlinks=False):
        directories.sort()
        for path in [Path(parent), *(Path(parent) / name for name in sorted(directories + files))]:
            stat = path.lstat()
            digest.update(os.fsencode(path.relative_to(root)))
            digest.update(f":{stat.st_mode}:{stat.st_mtime_ns}\n".encode())
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper", type=Path)
    args = parser.parse_args()
    subprocess.run(["codesign", "--verify", "--strict", str(args.helper)], check=True, timeout=10)
    signature = subprocess.run(["codesign", "--display", "--verbose=4", str(args.helper)],
                               check=True, capture_output=True, text=True, timeout=10).stderr
    assert "Signature=adhoc" in signature and "Runtime Version=" in signature, signature
    actual = Path.home() / "Library/WebKit"
    before = snapshot(actual)
    try:
        with tempfile.TemporaryDirectory(prefix="singz-site-home-", dir="/private/tmp") as directory, \
                http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            home = Path(directory).resolve()
            (home / "Library").mkdir()
            profile_root = home / "downloads"
            profile_root.mkdir(mode=0o700)
            environment = {**os.environ, "CFFIXED_USER_HOME": str(home),
                           "SINGZ_SITE_TEST_HOME": str(home)}
            origin = f"http://127.0.0.1:{server.server_port}"
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                focus = []
                for phase in ("set", "state"):
                    child = subprocess.run(
                        [str(args.helper.resolve()), "--root", str(profile_root),
                         "--test-origin", origin, "--spike", phase],
                        env=environment, capture_output=True, text=True, timeout=25,
                    )
                    assert child.returncode == 0, (phase, child.returncode, child.stdout, child.stderr)
                    reply = json.loads(child.stdout)
                    focus.append(reply.pop("keyWindow"))
                    assert reply == {"ok": True, "windowShown": True,
                                     "accessory": True, "script": {"hidden": True, "session": True}}, reply
                    print(f"{phase}: visible window, key={focus[-1]}, accessory activation, hidden script and session verified")
                identity = (profile_root / "site-profile-uuid").read_text()
                stores = list((home / "Library/WebKit").rglob(identity))
                assert stores, "WebKit did not place the named profile in the temporary user library"
                assert any(list(store.rglob("*.binarycookies")) for store in stores)
                assert focus == [True, True], "The visible spike window never received keyboard focus"
            finally:
                server.shutdown()
                thread.join(timeout=5)
    finally:
        assert snapshot(actual) == before, "Real Library/WebKit listing or mtimes changed"
        print("Real Library/WebKit listing and mtimes unchanged")


if __name__ == "__main__":
    main()
