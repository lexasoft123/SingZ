#!/usr/bin/env python3
"""Exercise the hardened site helper against synthetic HTTP loopback pages."""

import argparse
import base64
from contextlib import contextmanager
import http.server
import json
import os
import socket
from pathlib import Path
from queue import Queue
import subprocess
import sys
import tempfile
import threading
from urllib.parse import parse_qs, urlsplit

from test_native_site_spike import snapshot

MIB = 1024 * 1024
GATE = "/forum/tracker.php"
GATED = {GATE, "/forum/login.php", "/forum/viewtopic.php", "/forum/dl.php"}
SONG = {"query": "Песня + song", "offset": 50}
SIGN_IN_FORM = """<form id=login-form-quick><input name=login_username id=top-login-uname>
                  <input name=login_password id=top-login-pwd></form>"""


class Fixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def page(self, body, cookie=False, *, challenged=False, clearance=None, attachment=False):
        body = f"<!doctype html><meta charset=windows-1251><body>{body}</body>".encode("cp1251")
        self.send_response(403 if challenged else 200)
        if challenged:
            self.send_header("cf-mitigated", "challenge")
        if cookie:
            self.send_header("Set-Cookie", "bb_session=fixture; Path=/forum; Max-Age=300; HttpOnly")
        if clearance is not None:
            self.send_header("Set-Cookie", f"cf_clearance=fixture-{clearance}; Path=/forum; Max-Age=300; HttpOnly")
        if attachment:
            self.send_header("Content-Disposition", "attachment; filename=fixture.html")
        challenge = self.server.fixture.challenge
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", f"default-src 'none'; connect-src 'self' {challenge}; "
                         f"script-src 'unsafe-inline'; frame-src {challenge}")
        self.send_header("Content-Type", "text/html; charset=windows-1251")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass

    def redirect(self, target=None):
        self.send_response(302)
        self.send_header("Location", target or self.server.fixture.challenge + "/escape")
        self.end_headers()

    def do_GET(self):
        fixture = self.server.fixture
        url = urlsplit(self.path)
        query = parse_qs(url.query, encoding="cp1251")
        cookies = set(self.headers.get("Cookie", "").split("; "))
        connected = "bb_session=fixture" in cookies and not fixture.expired
        logged_in = "<span id=logged-in-username></span>" if connected else ""
        fixture.record(self.path)
        if url.path == "/challenge":
            fixture.challenge_loaded.set()
            return self.page(f"<script>parent.postMessage('passed','{fixture.origin}')</script>")
        if url.path in ("/escape", "/forum/fixture-popup"):
            fixture.escaped.set()
            return self.page("This request should have been blocked")
        if url.path == "/forum/fixture-popup-result":
            return self.page("Recorded")
        if url.path == "/forum/fixture-check-stopped":
            fixture.check_stopped.set()
            return self.page("Stopped")
        if url.path == "/forum/fixture-check-ready":
            if "fail" in query:
                return self.send_error(503)
            return self.page("ready", clearance=fixture.clearance) if fixture.solve.is_set() else self.send_error(404)
        if url.path == "/forum/fixture-auto-clear":
            return self.page("ready", clearance=fixture.clearance)
        if self.path == GATE:
            if fixture.gate_mode == "redirect":
                return self.redirect()
            if fixture.gate_mode == "attachment":
                return self.page(SIGN_IN_FORM, attachment=True)
            if fixture.gate_mode == "popup":
                return self.page("""<script>
                  const opened=Boolean(window.open('/forum/fixture-popup','_blank'));
                  fetch('/forum/fixture-popup-result?opened='+opened).then(()=>{
                    document.body.insertAdjacentHTML('beforeend','<span id=logged-in-username></span>');
                  });
                  </script>""")
        if url.path in GATED and (
            f"cf_clearance=fixture-{fixture.clearance}" not in cookies or
            (url.path == "/forum/dl.php" and query.get("t") == ["1010"])
        ):
            target = json.dumps(url.path + ("?" + url.query if url.query else ""))
            if fixture.mode == "auto":
                script = f"""setTimeout(async()=>{{
                  await fetch('/forum/fixture-auto-clear');
                  location.replace({target});
                }},700);"""
            else:
                probe = "/forum/fixture-check-ready"
                if fixture.mode == "fragile" and self.path == GATE and fixture.count(GATE) == 1:
                    probe += "?fail=1"
                script = f"""const poll=setInterval(async()=>{{
                  const response=await fetch({json.dumps(probe)});
                  if(response.status===503){{
                    clearInterval(poll);
                    await fetch('/forum/fixture-check-stopped');
                  }}else if(response.ok){{
                    clearInterval(poll);
                    location.replace({target});
                  }}
                }},200);"""
            return self.page(f"<div id=challenge-stage></div><script>{script}</script>", challenged=True)
        if url.path == "/forum/login.php":
            if fixture.expired:
                return self.page(SIGN_IN_FORM)
            return self.page(f"""<script>addEventListener('message',e=>{{
              if(e.origin==='{fixture.challenge}'&&e.data==='passed'){{
                location.assign('/forum/login-pause');
                setTimeout(()=>location.replace('/forum/login-success'),150);
              }}
            }});</script><iframe src='{fixture.challenge}/challenge'></iframe>""")
        if url.path == "/forum/login-pause":
            fixture.interstitial_started.set()
            fixture.interstitial_replaced.wait(timeout=3)
            return self.page("Superseded sign-in navigation")
        if url.path == "/forum/login-success":
            fixture.interstitial_replaced.set()
            return self.page("<span id=logged-in-username></span>", cookie=True)
        if url.path == "/forum/index.php":
            return self.page(logged_in)
        if url.path == GATE:
            if query.get("nm") == ["redirect"]:
                return self.redirect()
            if fixture.expired and url.query:
                return self.redirect("/forum/login.php")
            if not connected or query.get("nm") == ["expired"]:
                return self.page(SIGN_IN_FORM)
            if not url.query:
                return self.page(logged_in)
            if query.get("nm") == ["unknown"]:
                return self.page(logged_in + "Unexpected layout")
            if query.get("nm") == ["unreachable"]:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.close_connection = True
                return
            if query.get("nm") == ["download"]:
                return self.page(logged_in, attachment=True)
            if query != {"nm": ["Песня + song"], "o": ["10"], "s": ["2"], "start": ["50"]}:
                return self.send_error(400)
            return self.page(logged_in + """<table id=tor-tbl><tbody>
              <tr><td><a class=tLink href='/forum/viewtopic.php?t=88'>Тихая песня</a>
                <a class=tr-dl></a></td><td class=seedmed><b>3</b></td><td class=tor-size data-ts_text=420></td></tr>
              <tr><td><a class=tLink href='/forum/viewtopic.php?t=77'>Русская песня</a>
                <a class=tr-dl></a></td><td class=seedmed><b>9</b></td><td class=tor-size data-ts_text=120></td></tr>
              </tbody></table><a href='/forum/tracker.php?start=100'>More</a>""")
        if url.path != "/forum/dl.php":
            return self.send_error(404)
        if fixture.expired:
            return self.redirect("/forum/login.php")
        if not connected:
            return self.send_error(404)
        topic = query.get("t")
        if topic == ["1002"]:
            fixture.downloading.set()
            fixture.resume_response.wait(timeout=10)
        if topic == ["1003"]:
            return self.redirect()
        if topic == ["1005"]:
            return self.page(logged_in + "Unexpected file page")
        body = b"d1:ae" if topic != ["1004"] else b"d" + bytes(16 * MIB)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-bittorrent")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass


class LocalSites:
    def __init__(self):
        self.challenge_loaded = threading.Event()
        self.interstitial_started = threading.Event()
        self.interstitial_replaced = threading.Event()
        self.escaped = threading.Event()
        self.downloading = threading.Event()
        self.resume_response = threading.Event()
        self.solve = threading.Event()
        self.check_stopped = threading.Event()
        self.mode = "auto"
        self.gate_mode = None
        self.clearance = 0
        self.expired = False
        self.lock = threading.Condition()
        self.hits = []

    def record(self, path):
        with self.lock:
            self.hits.append(path)
            self.lock.notify_all()

    def count(self, path):
        with self.lock:
            return self.hits.count(path)

    def searches(self):
        with self.lock:
            return sum(path.startswith(f"{GATE}?nm=") for path in self.hits)

    def wait_for_gate(self, count):
        with self.lock:
            return self.lock.wait_for(lambda: self.hits.count(GATE) >= count, timeout=5)

    def paths(self):
        with self.lock:
            return list(self.hits)

    def reset_hits(self):
        with self.lock:
            self.hits.clear()

    def revoke(self, mode="auto"):
        self.mode = mode
        self.clearance += 1

    def __enter__(self):
        self.servers = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) for _ in range(2)]
        self.origin, self.challenge = (f"http://127.0.0.1:{server.server_port}" for server in self.servers)
        self.threads = []
        for server in self.servers:
            server.fixture = self
            thread = threading.Thread(target=server.serve_forever)
            self.threads.append(thread)
            thread.start()
        return self

    def __exit__(self, *_):
        self.resume_response.set()
        for thread, server in zip(self.threads, self.servers):
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()


class Site:
    def __init__(self, helper, home, sites, *, missing_runtime=False, visible_window=False):
        self.root = home / "downloads"
        self.root.mkdir(mode=0o700, exist_ok=True)
        command = [str(helper), "--root", str(self.root), "--test-origin", sites.origin,
                   "--test-challenge-origin", sites.challenge]
        if missing_runtime:
            command.append("--test-no-runtime")
        if visible_window:
            command.append("--test-show-window")
        if sys.platform == "darwin":
            command.append("--test-background")
        self.child = subprocess.Popen(
            command,
            env={**os.environ, "CFFIXED_USER_HOME": str(home), "SINGZ_SITE_TEST_HOME": str(home)},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self.frames = Queue()
        self.next_id = 1
        self.reader = threading.Thread(target=self.read_replies)
        self.reader.start()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if not self.child.stdin.closed:
            self.child.stdin.close()
        try:
            self.child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait(timeout=10)
        self.reader.join(timeout=5)
        self.child.stdout.close()

    def read_replies(self):
        for line in iter(lambda: self.child.stdout.readline(24 * MIB + 2), b""):
            self.frames.put(line)
        self.frames.put(None)

    def send(self, op, **fields):
        identifier = self.next_id
        self.next_id += 1
        self.wire(json.dumps({"v": 1, "id": identifier, "op": op, **fields}).encode())
        return identifier

    def wire(self, line):
        self.child.stdin.write(line + b"\n")
        self.child.stdin.flush()

    def receive(self, timeout=10):
        line = self.frames.get(timeout=timeout)
        assert line is not None, f"helper exited with status {self.child.wait(timeout=2)}"
        assert len(line) <= 24 * MIB + 1 and line.endswith(b"\n")
        reply = json.loads(line)
        assert reply["v"] == 1
        return reply

    def request(self, op, *, timeout=10, **fields):
        identifier = self.send(op, **fields)
        reply = self.receive(timeout)
        assert reply["id"] == identifier, reply
        return reply

    def ok(self, op, **fields):
        reply = self.request(op, **fields)
        assert reply["ok"] is True, reply
        return reply["data"]

    def error(self, code, op, **fields):
        reply = self.request(op, **fields)
        assert reply["ok"] is False and reply["error"]["code"] == code, reply

    def shutdown(self):
        self.ok("shutdown")
        self.child.stdin.close()
        assert self.child.wait(timeout=10) == 0
        assert self.frames.get(timeout=5) is None


@contextmanager
def temporary_profile():
    if os.name == "nt":
        with tempfile.TemporaryDirectory(prefix="singz-site-dl11-") as directory:
            yield Path(directory).resolve()
        return
    actual = Path.home() / "Library/WebKit"
    before = snapshot(actual)
    try:
        with tempfile.TemporaryDirectory(prefix="singz-site-dl4-", dir="/private/tmp") as directory:
            home = Path(directory).resolve()
            (home / "Library").mkdir()
            yield home
    finally:
        assert snapshot(actual) == before, "Real Library/WebKit paths or mtimes changed"


def verify(helper, *, protocol_only=False, visible_window=False):
    with temporary_profile() as home, LocalSites() as sites:
        with Site(helper, home, sites, visible_window=visible_window) as site:
            site.error("hello-required", "account")
            site.wire(b'{"id":21,"v":2,"op":"hello"}')
            assert site.receive()["error"]["code"] == "version-mismatch"
            site.wire(b"{")
            assert site.receive()["error"]["code"] == "invalid-request"
            site.wire(b" " * (64 * 1024 + 1))
            assert site.receive()["error"]["code"] == "frame-too-large"
            hello = site.ok("hello")
            assert set(hello["commands"]) == {"hello", "account", "connect", "logout", "search",
                                               "metadata", "abort", "shutdown"}
            site.error("unknown-operation", "download")
            site.error("invalid-request", "metadata", release="../1001")
            site.error("invalid-request", "search", query="x", offset=10001)
            site.error("invalid-search-chars", "search", query="🎶", offset=0)
            site.error("invalid-request", "account", title="sentinel")
            if protocol_only:
                site.shutdown()
                return hello["sourceStamp"]
            assert site.ok("account") == {"connected": False}
            site.error("login-required", "search", query="Песня + song", offset=50)
            assert site.ok("connect") == {"connected": True}
            site.error("invalid-request", "connect", purpose="verify")
            site.error("invalid-request", "connect", purpose="check", title="a\nb")
            assert sites.challenge_loaded.is_set()
            assert sites.interstitial_started.is_set() and sites.interstitial_replaced.is_set()
            assert site.ok("account") == {"connected": True}
            result = site.ok("search", query="Песня + song", offset=50)
            assert [release["id"] for release in result["releases"]] == ["77", "88"]
            assert result["releases"][0]["title"] == "Русская песня"
            assert result["nextOffset"] == 100 and result["hasMore"] is True
            site.error("login-required", "search", query="expired", offset=0)
            site.error("search-failed", "search", query="unknown", offset=0)
            site.error("blocked-response", "search", query="download", offset=0)
            site.error("load-failed", "search", query="redirect", offset=0)
            assert not sites.escaped.is_set(), "the site followed a cross-origin redirect"
            result = site.ok("metadata", release="1001")
            assert base64.b64decode(result["metadata"]) == b"d1:ae"
            site.error("load-failed", "metadata", release="1003")
            assert not sites.escaped.is_set(), "the metadata fetch followed a redirect"
            site.error("metadata-failed", "metadata", release="1004")
            pending = site.send("metadata", release="1002")
            assert sites.downloading.wait(timeout=10)
            site.error("busy", "account")
            abort = site.send("abort")
            replies = {item["id"]: item for item in (site.receive(), site.receive())}
            assert replies[pending]["error"]["code"] == "cancelled"
            assert replies[abort]["data"] == {"aborted": True}
            sites.resume_response.set()
            assert site.ok("abort") == {"aborted": False}
            site.shutdown()
        with Site(helper, home, sites) as site:
            site.ok("hello")
            assert site.ok("account") == {"connected": True}
            assert site.ok("logout") == {"connected": False}
            assert site.ok("account") == {"connected": False}
            site.shutdown()
        with Site(helper, home, sites) as site:
            site.ok("hello")
            assert site.ok("account") == {"connected": False}
            site.child.stdin.close()
            assert site.child.wait(timeout=10) == 0
            assert site.frames.get(timeout=5) is None
    return hello["sourceStamp"]


CASES = ("lost-file", "auto-check", "check-finished", "check-unfinished",
         "signed-out", "unfamiliar", "unfamiliar-file", "unreachable", "one-retry",
         "expired-search-redirect", "expired-file-redirect", "held-outage", "held-foreign-redirect",
         "gate-redirect", "gate-attachment", "gate-popup")
WINDOWS_CASES = ("check-reload",)


def verify_check_case(helper, case, *, visible_window=False):
    with temporary_profile() as home, LocalSites() as sites:
        if case in ("unfamiliar", "unreachable"):
            with Site(helper, home, sites, visible_window=visible_window) as signed_in:
                signed_in.ok("hello")
                assert signed_in.ok("connect") == {"connected": True}
                signed_in.shutdown()
            sites.reset_hits()
        with Site(helper, home, sites, visible_window=visible_window) as site:
            site.ok("hello")
            if case.startswith("gate-"):
                sites.gate_mode = case.removeprefix("gate-")
                if case == "gate-popup":
                    assert site.ok("connect", purpose="check") == {"connected": True}
                    blocked = sites.count("/forum/fixture-popup-result?opened=false")
                    opened = sites.count("/forum/fixture-popup-result?opened=true")
                    assert blocked + opened == 1, sites.hits
                    if os.name == "posix":
                        assert blocked == 1, sites.hits
                else:
                    code = "blocked-origin" if case == "gate-redirect" else "blocked-response"
                    site.error(code, "search", **SONG)
                assert sites.count(GATE) == 1 and not sites.escaped.wait(timeout=0.25), sites.hits
            elif case == "signed-out":
                site.error("login-required", "search", **SONG)
                assert sites.count(GATE) == 2 and sites.searches() == 0, sites.hits
            elif case == "unfamiliar":
                site.error("search-failed", "search", query="unknown", offset=0)
                assert sites.count(GATE) == 1 and sites.searches() == 1, sites.hits
            elif case == "unreachable":
                site.error("load-failed", "search", query="unreachable", offset=0)
                assert sites.count(GATE) == 1 and sites.searches() >= 1, sites.hits
            else:
                assert site.ok("connect") == {"connected": True}
                site.ok("search", **SONG)
                sites.reset_hits()
                if case == "lost-file":
                    sites.revoke()
                    assert base64.b64decode(site.ok("metadata", release="1001")["metadata"]) == b"d1:ae"
                    assert sites.count("/forum/dl.php?t=1001") == 2 and sites.count(GATE) == 2, sites.hits
                elif case == "auto-check":
                    sites.revoke()
                    assert site.ok("search", **SONG)["releases"], sites.hits
                    assert sites.searches() == 2 and sites.count(GATE) == 2, sites.hits
                elif case == "one-retry":
                    site.error("challenge", "metadata", release="1010")
                    assert sites.count("/forum/dl.php?t=1010") == 2 and sites.count(GATE) == 1, sites.hits
                elif case == "unfamiliar-file":
                    site.error("unfamiliar-page", "metadata", release="1005")
                    assert sites.count("/forum/dl.php?t=1005") == 1 and sites.count(GATE) == 0, sites.hits
                elif case in ("expired-search-redirect", "expired-file-redirect"):
                    sites.expired = True
                    if case == "expired-search-redirect":
                        site.error("login-required", "search", **SONG)
                        assert sites.searches() == 1, sites.hits
                    else:
                        site.error("login-required", "metadata", release="1001")
                        assert sites.count("/forum/dl.php?t=1001") == 1, sites.hits
                    assert sites.count(GATE) == 1 and sites.count("/forum/login.php") == 0, sites.hits
                elif case in ("held-outage", "held-foreign-redirect"):
                    query = "unreachable" if case == "held-outage" else "redirect"
                    site.error("load-failed", "search", query=query, offset=0)
                    hits = sites.paths()
                    assert sites.count(GATE) == 1, hits
                    recovery = hits.index(GATE)
                    search = f"{GATE}?nm={query}&"
                    assert any(path.startswith(search) for path in hits[:recovery]), hits
                    assert any(path.startswith(search) for path in hits[recovery + 1:]), hits
                    assert not sites.escaped.is_set(), hits
                else:
                    sites.revoke("fragile" if case == "check-reload" else "manual")
                    site.error("challenge", "search", timeout=23, **SONG)
                    assert sites.searches() == 1 and sites.count(GATE) == 1, sites.hits
                    if case == "check-reload":
                        assert sites.check_stopped.is_set(), "the held challenge never abandoned its failed request"
                    check = site.send("connect", purpose="check", title="Fixture browser check")
                    site.error("busy", "account")
                    fresh = os.name == "nt" or case == "check-reload"
                    gate_count = 2 if fresh else 1
                    if fresh:
                        assert sites.wait_for_gate(gate_count), "check kept the page that could not resume"
                    if case in ("check-finished", "check-reload"):
                        sites.solve.set()
                        reply = site.receive()
                        assert reply == {"v": 1, "id": check, "ok": True, "data": {"connected": True}}, reply
                        assert sites.count(GATE) == gate_count + 1 and sites.searches() == 1, sites.hits
                        assert site.ok("search", **SONG)["releases"]
                        assert sites.count(GATE) == gate_count + 1 and sites.searches() == 2, sites.hits
                    else:
                        close = site.send("test-close-check")
                        replies = {item["id"]: item for item in (site.receive(), site.receive())}
                        assert replies[check]["error"]["code"] == "check-not-finished", replies
                        assert replies[close]["ok"], replies
                        assert sites.searches() == 1 and sites.count(GATE) == gate_count, sites.hits
            assert sites.count("/forum/index.php") == 0, sites.hits
            site.shutdown()
    print(f"PASS {case}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--helper", type=Path, required=True)
    parser.add_argument("--release-helper", type=Path, required=True)
    parser.add_argument("--protocol-only", action="store_true", help="Run without initializing the browser")
    parser.add_argument("--visible-window", action="store_true", help="Show the Windows fixture sign-in window")
    parser.add_argument("--case", choices=CASES + WINDOWS_CASES,
                        help="Run one browser-check regression for baseline comparison")
    args = parser.parse_args()
    if args.visible_window and (os.name != "nt" or args.protocol_only):
        parser.error("--visible-window requires the full Windows fixture")
    if args.case:
        return verify_check_case(args.helper.resolve(), args.case, visible_window=args.visible_window)
    test_stamp = verify(args.helper.resolve(), protocol_only=args.protocol_only, visible_window=args.visible_window)
    if not args.protocol_only:
        for case in CASES + (WINDOWS_CASES if os.name == "nt" else ()):
            verify_check_case(args.helper.resolve(), case, visible_window=args.visible_window)
    if os.name == "nt":
        with temporary_profile() as home, LocalSites() as sites, Site(
            args.helper.resolve(), home, sites, missing_runtime=True,
        ) as site:
            site.ok("hello")
            site.error("webview2-missing", "account")
            site.shutdown()
    with temporary_profile() as home:
        root = home / "must-not-exist"
        rejection = subprocess.run(
            [args.release_helper.resolve(), "--root", root, "--test-origin", "http://127.0.0.1:9"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=5,
        )
        assert rejection.returncode == 2 and not root.exists()
        release = subprocess.run(
            [args.release_helper.resolve(), "--root", root],
            env={**os.environ, "CFFIXED_USER_HOME": str(home)},
            input=b'{"v":1,"id":1,"op":"hello"}\n{"v":1,"id":2,"op":"shutdown"}\n',
            capture_output=True, timeout=10,
        )
        assert release.returncode == 0, release.stderr
        hello, stopped = [json.loads(line) for line in release.stdout.splitlines()]
        assert hello["ok"] and hello["data"]["sourceStamp"] != test_stamp
        assert stopped["ok"]
    if args.protocol_only:
        print("PASS protocol framing, input validation, shutdown and release argument rejection")
    else:
        print("PASS protocol, fixed origin, challenge, sign-in, CP1251, metadata, abort, persistent session and logout")


if __name__ == "__main__":
    main()
