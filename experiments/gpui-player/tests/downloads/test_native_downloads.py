#!/usr/bin/env python3
"""Hidden, muted GPUI downloads test using synthetic WebKit pages and a loopback seeder."""
import argparse
import contextlib
import dataclasses
import hashlib
import http.server
import json
import math
import os
from pathlib import Path
import selectors
import shutil
import signal
import struct
import subprocess
import tempfile
import threading
import time
import urllib.parse
import wave


@dataclasses.dataclass
class Fixture:
    metadata: bytes
    solve_check: Path
    challenge: str = ""
    clearance: int = 0
    touched: dict = dataclasses.field(default_factory=dict)
    lock: threading.Lock = dataclasses.field(default_factory=threading.Lock)

    def hit(self, key):
        with self.lock:
            self.touched[key] = self.touched.get(key, 0) + 1


class Site(http.server.BaseHTTPRequestHandler):
    paged_topics = range(77101, 77132)

    def log_message(self, *_):
        pass

    def send(self, body, *, media="text/html; charset=utf-8", cookie=False, challenged=False, clearance=None):
        body = body.encode() if isinstance(body, str) else body
        self.send_response(403 if challenged else 200)
        if challenged:
            self.send_header("cf-mitigated", "challenge")
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if cookie:
            self.send_header("Set-Cookie", "bb_session=local-fixture; Path=/; Max-Age=3600; HttpOnly")
        if clearance is not None:
            self.send_header("Set-Cookie", f"cf_clearance=fixture-{clearance}; Path=/forum; HttpOnly")
        self.end_headers()
        with contextlib.suppress(ConnectionError):
            self.wfile.write(body)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path = url.path
        fixture = self.server.fixture
        fixture.hit(path)
        cookies = set(self.headers.get('Cookie', '').split('; '))
        logged_in = 'bb_session=local-fixture' in cookies
        account = '<span id="logged-in-username">Local fixture</span>'
        query = urllib.parse.parse_qs(url.query).get('nm', [''])[0]
        if path == '/forum/tracker.php' and query:
            fixture.hit(f'search:{query}')
            if query == 'Browser check':
                fixture.clearance = 1
        if path in ('/forum/login.php', '/forum/tracker.php', '/forum/viewtopic.php', '/forum/dl.php'):
            if f'cf_clearance=fixture-{fixture.clearance}' not in cookies:
                target = json.dumps(self.path)
                return self.send(f"""<!doctype html><div id=challenge-stage></div><script>
                  const timer=setInterval(async()=>{{
                    if((await fetch('/forum/fixture-clearance')).ok){{
                      clearInterval(timer);
                      location.replace({target});
                    }}
                  }},200);
                  </script>""", challenged=True)
        match path:
            case '/forum/fixture-clearance':
                if fixture.clearance and not fixture.solve_check.exists():
                    self.send_error(404)
                else:
                    self.send('ready', clearance=fixture.clearance)
            case '/forum/login.php':
                challenge = fixture.challenge
                self.send(f"""<!doctype html><script>
                  addEventListener('message', e => {{
                    if (e.origin === {json.dumps(challenge)} && e.data === 'fixture-passed')
                      location.replace('/forum/fixture-session');
                  }});
                  </script><iframe src='{challenge}/challenge'></iframe>""")
            case '/challenge':
                self.send("<!doctype html><script>parent.postMessage('fixture-passed', '*')</script>")
            case '/forum/fixture-session':
                self.send(account, cookie=True)
            case '/forum/index.php':
                self.send(account if logged_in else '<h1>Sign in</h1>')
            case '/forum/tracker.php':
                if not logged_in or query == 'Expired':
                    self.send('<h1>Sign in</h1><form id="login-form-quick"><input name="login_username"></form>')
                elif not query:
                    self.send(account)
                elif query == 'Nothing':
                    self.send(f'{account}<p>Ничего не найдено</p>')
                elif query == 'Paged Fixture':
                    rows = ''.join(f"""<tr>
                        <td><a class=tLink href='/forum/viewtopic.php?t={topic}'>Fixture release {topic}</a>
                        <a class=tr-dl href='/forum/dl.php?t={topic}'></a></td>
                        <td class=seedmed><b>3</b></td><td class=tor-size data-ts_text=14000000></td>
                        </tr>""" for topic in self.paged_topics)
                    self.send(f'{account}<table id=tor-tbl><tbody>{rows}</tbody></table>')
                else:
                    self.send(f"""{account}<table id=tor-tbl><tbody><tr>
                      <td><a class=tLink href='/forum/viewtopic.php?t=77001'>Fixture release</a>
                      <a class=tr-dl href='/forum/dl.php?t=77001'></a></td>
                      <td class=seedmed><b>3</b></td><td class=tor-size data-ts_text=14000000></td>
                      </tr></tbody></table>""")
            case '/forum/dl.php' if logged_in and (
                url.query == 't=77001' or url.query in {f't={topic}' for topic in self.paged_topics}
            ):
                self.send(fixture.metadata, media='application/x-bittorrent')
            case _:
                self.send_error(404)


@contextlib.contextmanager
def listener(fixture):
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Site) as server:
        server.fixture = fixture
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join(timeout=3)


def wav(path, seconds, tone):
    rate = 44100
    amplitudes = [round(1000 * math.cos(i * math.tau * tone / rate)) for i in range(rate)]
    samples = b''.join(struct.pack('<hh', amp, amp) for amp in amplitudes)
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((2, 2, rate, 0, 'NONE', 'not compressed'))
        for _ in range(seconds):
            audio.writeframesraw(samples)


@contextlib.contextmanager
def seed(fixture, root, profile):
    album = root / 'seed/album'
    album.mkdir(parents=True)
    wav(album / 'first.wav', 80, 440)
    wav(album / 'second.wav', 18, 220)
    with subprocess.Popen(['/usr/bin/sandbox-exec', '-f', profile, fixture, 'seed-wave', root, '16', '512'],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                if not selector.select(15):
                    raise RuntimeError('Loopback seeder did not listen within 15 seconds')
            port = int(child.stdout.readline())
            yield port, (root / 'album.torrent').read_bytes(), album / 'first.wav'
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)


def digest(path):
    with path.open('rb') as data:
        return hashlib.file_digest(data, 'sha256').hexdigest()


def child_usage(pid):
    listed = subprocess.run(['/usr/bin/pgrep', '-P', str(pid)], capture_output=True, text=True, timeout=2)
    pids = [value for value in listed.stdout.split() if value.isdecimal()]
    if not pids:
        return {}
    result = subprocess.run(['/bin/ps', '-p', ','.join(pids), '-o', 'rss=,comm='],
                            capture_output=True, text=True, timeout=2)
    children = {}
    for row in result.stdout.splitlines():
        columns = row.split(maxsplit=1)
        if len(columns) == 2 and columns[0].isdecimal():
            name = Path(columns[1]).name
            if name in ('singz-gpui-torrent', 'singz-gpui-site', 'singz-gpui-audio'):
                children[name] = int(columns[0]) * 1024
    return children


def foreground():
    return subprocess.run(['/usr/bin/lsappinfo', 'front'], text=True, capture_output=True, timeout=2).stdout.strip()


def launch(app, stage, phase, env, profile, timeout):
    stage.mkdir()
    env = {**env, 'SINGZ_GPUI_DOWNLOADS_PHASE': phase, 'SINGZ_GPUI_DOWNLOADS_E2E': str(stage)}
    seen = []
    before, start = foreground(), time.monotonic()
    with (stage / 'app.log').open('w') as log:
        child = subprocess.Popen(['/usr/bin/sandbox-exec', '-f', profile, app], env=env,
                                 stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            while child.poll() is None:
                elapsed = time.monotonic() - start
                if elapsed >= timeout:
                    raise TimeoutError(f'{phase} exceeded {timeout} seconds')
                seen.append({'seconds': elapsed, 'children': child_usage(child.pid),
                             'siteLastRequest': (stage / 'site-last-request').exists()})
                time.sleep(0.35)
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
    (stage / 'children.json').write_text(json.dumps(seen, indent=2))
    if before != foreground():
        raise AssertionError('The foreground application changed during the hidden test')
    if child.returncode != 0 or not (stage / 'passed').exists():
        error = (stage / 'error').read_text() if (stage / 'error').exists() else 'no result'
        raise RuntimeError(f'{phase} failed: {error}; see {stage / "app.log"}')
    return seen


def sandbox(scratch):
    home = Path.home()
    library = home / 'Library'
    data = [library / 'Application Support/SingZ', library / 'Application Support/SingZ-GPUI',
            home / 'Documents/SingZ', home / 'Music/SingZ']
    # The helper and all descendants have no outgoing IP access outside
    # loopback. Local system IPC remains available for system WebKit.
    paths = '\n'.join(f' (subpath {json.dumps(str(path))})' for path in data)
    webkit = json.dumps(str(library / 'WebKit'))
    profile = scratch / 'local.sb'
    profile.write_text(f'''(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny file-read* file-write*{paths}
)
(deny file-write* (subpath {webkit}))
''')
    return profile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--engine', type=Path, required=True)
    parser.add_argument('--site', type=Path, required=True)
    parser.add_argument('--fixture', type=Path, required=True)
    parser.add_argument('--audio', type=Path, required=True, help='directory from build-gpui-native.py')
    parser.add_argument('--timeout', type=int, default=180, help='external per-launch deadline in seconds')
    parser.add_argument('--negative-control', choices=['skip-peer'])
    parser.add_argument('--audio-budget', action='store_true', help='compare callback counters with muted playback')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory(prefix='singz-native-downloads-', dir='/private/tmp') as name:
        scratch = Path(name).resolve()
        profile = sandbox(scratch)
        home = scratch / 'home'
        (home / 'Library').mkdir(parents=True)
        config = home / 'singz-fixture'
        config.mkdir()
        projects = scratch / 'projects'
        projects.mkdir()
        binaries = scratch / 'bin'
        binaries.mkdir()
        for item in args.audio.iterdir():
            target = binaries / item.name
            if item.is_dir():
                shutil.copytree(item, target)
            elif item.is_file():
                shutil.copy2(item, target)
        app = shutil.copy2(args.app.resolve(), binaries / 'singz-gpui-player')
        shutil.copy2(args.engine.resolve(), binaries / 'singz-gpui-torrent')
        shutil.copy2(args.site.resolve(), binaries / 'singz-gpui-site')
        with seed(args.fixture.resolve(), scratch / 'torrent', profile) as (port, metadata, wave_file):
            fixture = Fixture(metadata, args.out / 'start' / 'solve-check')
            with listener(fixture) as challenge, listener(fixture) as origin:
                fixture.challenge = challenge
                env = {**os.environ, 'SINGZ_GPUI_BACKGROUND': '1', 'SINGZ_NO_SYNC': '1', 'SINGZ_MUTE': '1',
                       'SINGZ_GPUI_CONFIG_DIR': str(config), 'SINGZ_USERDATA_DIR': str(config),
                       'SINGZ_GPUI_PROJECTS_ROOT': str(projects), 'SINGZ_MODELS_DIR': str(scratch / 'models'),
                       'SINGZ_PACK_DIR': str(scratch / 'packs'), 'SINGZ_GPUI_DOWNLOADS_SITE_HOME': str(home),
                       'SINGZ_GPUI_DOWNLOADS_SITE_ORIGIN': origin, 'SINGZ_GPUI_DOWNLOADS_CHALLENGE_ORIGIN': challenge}
                if args.negative_control != 'skip-peer':
                    env['SINGZ_GPUI_DOWNLOADS_PEER'] = str(port)
                samples = launch(app, args.out / 'idle', 'idle', env, profile, args.timeout)
                assert not any({'singz-gpui-site', 'singz-gpui-torrent'} & item['children'].keys() for item in samples), 'Idle launch started a downloads helper'
                samples = launch(app, args.out / 'start', 'start', env, profile, args.timeout)
                assert (config / 'torrent-downloads/queue.bencode').is_file(), 'Queue was not persisted'
                assert (config / 'torrent-downloads/resume.bencode').is_file(), 'Pause did not leave a resume checkpoint'
                if args.audio_budget:
                    baseline = shutil.copy2(wave_file, scratch / 'baseline.wav')
                    env['SINGZ_GPUI_DOWNLOADS_AUDIO_BASELINE'] = baseline
                resumed = launch(app, args.out / 'resume', 'resume', env, profile, args.timeout)
                samples += resumed
                account = next(item['seconds'] for item in resumed if item['siteLastRequest'])
                retired = next((item['seconds'] for item in resumed if item['siteLastRequest']
                                and 'singz-gpui-site' not in item['children']), None)
                assert retired is not None and 50 < retired - account < 63, 'Site helper did not retire on its idle deadline'
                retained = config / 'torrent-downloads/imports/77001-0/first.wav'
                assert digest(retained) == digest(wave_file), 'Opening removed or changed the retained original'
                assert not (config / 'torrent-downloads/imports/77001-1/second.wav').exists(), 'Cancelled song became Ready'
                assert fixture.touched.get('/challenge', 0) >= 2, 'The fixture challenge frame was skipped'
                assert fixture.touched.get('search:Expired', 0) == 1, 'The sign-in-required page was skipped'
                assert fixture.touched.get('search:Browser check', 0) == 1, 'The stopped request was repeated'
                assert fixture.touched.get('/forum/index.php', 0) == 0, 'The site helper used an ungated page'
                peak = max((item['children'].get('singz-gpui-torrent', 0) for item in samples), default=0)
                assert 0 < peak < 150 * 1024 * 1024, f'Torrent engine maximum RSS {peak} is outside the budget'
                (args.out / 'summary.json').write_text(json.dumps({
                    'fixtureRequests': fixture.touched, 'torrentPeakRssBytes': peak,
                    'retainedDigest': digest(retained), 'hiddenWindow': True, 'muted': True,
                    'siteIdleSeconds': retired - account, 'liveFps': 'unmeasured in a hidden window',
                    'nativeAudioCounterComparison': json.loads((args.out / 'resume/audio-counters.json').read_text())
                    if args.audio_budget else 'run with --audio-budget to measure',
                }, indent=2))
    print('Native downloads passed')


if __name__ == '__main__':
    main()
