"""Live voice monitoring and buffer sizes through Settings (ADR 0019, WP5).

The app runs hidden and muted over a fake-host audio helper that this harness wraps in a
logging proxy, so the helper's stdin is a witness: every command line the app sends is
written to a log and asserted on here.

  run       Mac only. A song plays; the Speaker turns monitoring on. No `park` is sent, the
            playhead keeps advancing, the playback epoch, graph generation and helper process
            do not change; a level change is a `monitor-gain` on the same monitor generation;
            turning it off sends `monitor-end`. A size change is saved and sent; during a take
            it reports `take-recording` and applies once the take ends.
  strip     Mac only. The player journey: Speaker and level in the voice strip, away to Settings and
            back, another song, then stop from the title-bar chip. One monitor generation, one
            `monitor-begin`, one `monitor-end` (sent by the chip), no `park`.
  platform  Every platform. The monitor and buffer controls are disabled with the typed text
            and the app sends the helper nothing. On Linux and Windows this is the real
            platform; on the Mac a test-only override forces the same branch.
  negative  Mac only. The pre-WP7 park flow (the retired Settings "Start monitor") driven through
            the same proxy must FAIL the very assertions `run` passes. Its output is recorded.

Usage: test_native_voice_monitor_ui.py <app> <out> [run|strip|platform|negative|all] [legacy app]
"""
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import wave

app = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2]).resolve()
which = sys.argv[3] if len(sys.argv) > 3 else 'all'
legacy = Path(sys.argv[4]).resolve() if len(sys.argv) > 4 else None
assert which in ('run', 'strip', 'platform', 'negative', 'all'), which
assert which != 'negative' or (legacy and legacy.is_file() and legacy != app), 'Negative control requires a pre-WP7 runtime'
out.mkdir(parents=True, exist_ok=True)
mac = platform.system() == 'Darwin'
DEADLINE = time.monotonic() + 900
DUPLEX = 'singz:fake-duplex'

PROXY = r'''#!{python}
import json, os, subprocess, sys, threading, time
log = open({log!r}, 'a', buffering=1)
def note(row):
    row.update(t=time.time(), pid=os.getpid())
    log.write(json.dumps(row) + '\n')
note({{'argv': sys.argv[1:]}})
child = subprocess.Popen([{helper!r}, '--test-fake-host', *sys.argv[1:]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def forward_out():
    for chunk in iter(lambda: child.stdout.read1(65536), b''):
        sys.stdout.buffer.write(chunk); sys.stdout.buffer.flush()
threading.Thread(target=forward_out, daemon=True).start()
try:
    for line in sys.stdin.buffer:
        note({{'cmd': line.decode('utf-8', 'replace').rstrip('\r\n')}})
        child.stdin.write(line); child.stdin.flush()
except (BrokenPipeError, OSError):
    pass
finally:
    try: child.stdin.close()
    except OSError: pass
    try: code = child.wait(timeout=5)
    except subprocess.TimeoutExpired: child.kill(); code = child.wait()
    sys.exit(code if code >= 0 else 1)
'''


def tone(path, rate, seconds):
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        audio.writeframes(b''.join(struct.pack('<h', int(8000 * math.sin(i * math.tau * 220 / rate)))
                                   for i in range(rate * seconds)))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fixture(root, name='Voice monitor fixture'):
    """A song in the library: created, then verified, before any launch."""
    project = root / 'library' / name
    (project / 'stems').mkdir(parents=True)
    tone(project / 'stems/vocals.wav', 48000, 20)
    (project / 'project.json').write_text(json.dumps({'version': 2, 'name': name,
        'settings': {'beat': {'beats': [i * .5 for i in range(40)], 'bpm': 120, 'beatsPerBar': 4, 'downbeat': 0,
            'downbeats': list(range(0, 40, 4)), 'autoDownbeats': list(range(0, 40, 4)), 'source': 'manual'},
            'melody': {'detVersion': 4, 'hopSec': .025, 'f0': ' '.join(['2400'] * 800)}}}))
    assert json.loads((project / 'project.json').read_text())['name'] == name
    assert (project / 'stems/vocals.wav').stat().st_size > 1_000_000, 'fixture stem is not a real recording'
    assert str(project).startswith(str(root)) and 'Documents/SingZ' not in str(project)
    return project


def launch(root, name, stage, proxy=True, extra=None, timeout=150, config=None):
    project = fixture_project
    folder = out / name
    folder.mkdir(parents=True, exist_ok=True)
    for stale in ['result.json', 'failure.txt']:
        (folder / stale).unlink(missing_ok=True)
    config = config or root / f'config-{name}'
    config.mkdir(exist_ok=True)
    log = folder / 'helper-commands.jsonl'
    log.write_text('')
    env = {k: v for k, v in os.environ.items() if not k.startswith('SINGZ_') or k in ('SINGZ_LANG', 'SINGZ_NO_SYSTEM_ENGINES')}
    env.update(SINGZ_MUTE='1', SINGZ_NO_SYNC='1', SINGZ_GPUI_BACKGROUND='1', SINGZ_GPUI_TEST_NO_CAPTURE='1',
        SINGZ_GPUI_CONFIG_DIR=str(config), SINGZ_GPUI_PROJECTS_ROOT=str(root / 'library'),
        SINGZ_GPUI_TEST_PROJECT=str(project), SINGZ_GPUI_VOICE_MONITOR_TEST=str(folder),
        SINGZ_GPUI_VOICE_STAGE=stage, SINGZ_GPUI_VOICE_LOG=str(log), SINGZ_GPUI_VOICE_SECOND=str(second_project))
    if proxy:
        helper = app.with_name('singz-gpui-audio.exe' if os.name == 'nt' else 'singz-gpui-audio')
        assert helper.is_file(), helper
        wrapper = root / f'audio-helper-{name}'
        wrapper.write_text(PROXY.format(python=sys.executable, log=str(log), helper=str(helper)))
        wrapper.chmod(0o700)
        env['SINGZ_GPUI_AUDIO_HELPER'] = str(wrapper)
    env.update(extra or {})
    with (folder / 'app.log').open('w') as app_log:
        child = subprocess.Popen([str(app)], env=env, stdout=app_log, stderr=subprocess.STDOUT)
        try:
            child.wait(timeout=min(timeout, max(5, DEADLINE - time.monotonic())))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
    failure = (folder / 'failure.txt')
    assert child.returncode == 0 and not failure.exists() and (folder / 'result.json').is_file(), \
        (failure.read_text() if failure.exists() else '') + (folder / 'app.log').read_text()[-4000:]
    rows = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
    return json.loads((folder / 'result.json').read_text()), rows, config


def verbs(rows):
    return [(row['cmd'].split() or [''])[0] for row in rows if 'cmd' in row]


def no_park(result, rows):
    sent = verbs(rows)
    assert 'park' not in sent and 'unpark' not in sent, f'the helper was told to park playback: {[v for v in sent if "park" in v]}'


def keeps_advancing(result, rows):
    before, during = result['before'], result['during']
    assert during['playing'] and not during['parked'], f'playback stopped while monitoring: {during}'
    assert during['position'] > before['position'] + 0.4, f'the playhead did not keep advancing: {before["position"]} -> {during["position"]}'


def same_generation(result, rows):
    before, during = result['before'], result['during']
    assert (before['epoch'], before['graphGeneration']) == (during['epoch'], during['graphGeneration']), \
        f'the playback generation changed: {before} -> {during}'


CHECKS = [no_park, keeps_advancing, same_generation]


def evaluate(result, rows):
    """The WP5 monitoring assertions. `run` passes them; the pre-WP7 park flow must not."""
    for check in CHECKS:
        check(result, rows)


if which in ('run', 'all') and not mac:
    print('SKIP run: the live monitor and buffer sizes need macOS CoreAudio; Linux and Windows run the platform stage')
fixture_project = second_project = None
with tempfile.TemporaryDirectory(prefix='singz-voice-monitor-') as folder:
    root = Path(folder).resolve()
    fixture_project = fixture(root)
    second_project = fixture(root, 'Voice monitor second')

    if which in ('run', 'all') and mac:
        result, rows, config = launch(root, 'run', 'run')
        evaluate(result, rows)
        assert result['keyboardGain'] is True, result
        sent = verbs(rows)
        pids = {row['pid'] for row in rows if 'cmd' in row and row['cmd'].split()[0] in ('play', 'monitor-begin', 'monitor-gain', 'monitor-end')}
        assert len(pids) == 1, f'monitoring ran on a different helper process than playback: {pids}'
        assert sent.count('monitor-begin') == 1, f'the monitor was begun {sent.count("monitor-begin")} times'
        assert sent.count('monitor-gain') >= 1 and sent.count('monitor-end') == 1, sent
        assert 'play' in sent
        gain = result['gain']
        assert gain['generationBefore'] == gain['generationAfter'] and gain['generationBefore'] != 0, f'a level change moved the monitor generation: {gain}'
        assert abs(gain['after'] - gain['before']) > 3, gain
        assert result['availability'] == 'available'
        on, off = result['viewOn'], result['viewOff']
        assert on['on'] and on['label'] and on['label'] != off['label'] and on['state'] != off['state'], (on, off)
        assert not off['on'] and result['afterOff']['playing'], 'playback did not survive turning the monitor off'
        buffer = result['buffer']
        assert buffer['applied']['saved'][DUPLEX] == 256 and buffer['audioJson'][DUPLEX] == 256, buffer
        assert verbs(rows).count('buffers-apply') >= 2
        pending = result['pendingDuringTake']
        assert pending['state']['status']['pending'] is True and pending['state']['status']['reason'] == 'TakeRecording', pending
        assert pending['noteDrawn'] is True, 'the take-recording text is not drawn'
        assert pending['audioJson'][DUPLEX] == 64, 'a size change during a take must still be saved'
        later = result['appliedAfterTake']['status']
        assert later['pending'] is False and later['outputRequested'] == 64, later
        # The saved map reaches the helper as one whole sequence per change.
        for index, row in enumerate(rows):
            if row.get('cmd', '').startswith('buffers-begin'):
                count = int(row['cmd'].split()[1])
                follow = [v for v in verbs(rows[index + 1:]) if v.startswith('buffers-')][:count + 1]
                assert follow == ['buffers-add'] * count + ['buffers-apply'], (row, follow)
        # Relaunch over the same config: the helper receives the saved map by itself and Settings shows it.
        saved = json.loads((config / 'audio.json').read_text())['bufferFrames']
        assert saved == {DUPLEX: 64}, saved
        again, rows2, _ = launch(root, 'relaunch', 'relaunch', config=config, timeout=90)
        sent2 = verbs(rows2)
        assert 'buffers-begin' in sent2 and sent2.index('buffers-apply') > sent2.index('buffers-add'), sent2
        add = [r['cmd'] for r in rows2 if r.get('cmd', '').startswith('buffers-add')]
        assert len(add) == 1 and add[0].split()[-1] == '64', add
        assert not [v for v in sent2 if v.startswith('monitor-')] or sent2.index('buffers-apply') < sent2.index('monitor-availability'), 'the saved sizes must precede everything else'
        assert again['audioUnchanged'] is True, 'opening Settings rewrote audio.json'
        assert again['shown']['view']['options'][again['shown']['view']['selected']][0] == 64, again['shown']['view']
        # The helper's own echo of what it holds (no output stream is open yet, so no requested size to read).
        assert again['shown']['status']['preferences'] == {DUPLEX: 64}, again['shown']['status']
        print('PASS run: monitor on without park, playhead and generation unchanged, gain keeps the monitor generation, size applies after a take')

    if which in ('strip', 'all') and mac:
        result, rows, _ = launch(root, 'strip', 'strip', timeout=120)
        sent = verbs(rows)
        assert 'park' not in sent and 'unpark' not in sent, sent
        assert sent.count('monitor-begin') == 1 and sent.count('monitor-end') == 1 and sent.count('monitor-gain') >= 1, sent
        begin, end = sent.index('monitor-begin'), sent.index('monitor-end')
        pids = {row['pid'] for row in rows if 'cmd' in row and row['cmd'].split()[0] in ('monitor-begin', 'monitor-gain', 'monitor-end')}
        assert len(pids) == 1, f'monitoring changed helper process: {pids}'
        loads = [v for v in sent[begin + 1:end] if v == 'project-begin']
        assert loads, f'no song was loaded while the monitor ran: {sent[begin:end]}'
        generation = result['on']['voice']['monitor']['generation']
        assert generation != 0
        # The strip and chip show what Settings shows, at every step.
        assert result['start']['strip']['speaker'] and not result['start']['chip']['visible']
        # The rest of Electron's strip: the input picker lists every channel of the (fake) device and
        # saves the choice, the take level fader moves the take's level, the settings dialog opens and closes.
        start = result['start']['strip']
        assert all(start[key] for key in ('input', 'meter', 'clip', 'level', 'gear')), start
        assert result['picker']['options'] == 8 and result['picker']['channel'] == 1, result['picker']
        assert result['takeLevel'] < 90 and result['parity']['level'] == result['takeLevel'], (result['takeLevel'], result['parity']['level'])
        assert result['parity']['strip']['picker'] is False and result['parity']['strip']['settings'] is False, result['parity']['strip']
        # Escape closes the Voice track settings and nothing behind them (karaoke, the selection), and the gear
        # has focus again; the Done button does the same (the journey itself waits for the focus).
        assert result['escape']['before'] == result['escape']['after'] and result['escape']['after']['screen'] is True, result['escape']
        # While the monitor runs the one fader is the monitor level, and the meter is drawn.
        assert result['on']['strip']['meter'] and not result['on']['strip']['level'], result['on']['strip']
        for step in ('on', 'level', 'settings', 'back', 'switched'):
            row = result[step]
            assert row['voice']['monitor']['on'] is True and row['voice']['monitor']['generation'] == generation, (step, row['voice']['monitor'])
            assert row['chip']['visible'] is False, (step, row['chip'])
            assert row['voice']['view']['on'] is True, step
        for step in ('on', 'level', 'back', 'switched'):
            assert result[step]['screen'] == 'player' and result[step]['strip']['fader'] and result[step]['strip']['badge'], (step, result[step]['strip'])
        assert result['settings']['screen'] == 'settings'
        assert result['level']['voice']['monitor']['gainDb'] != result['on']['voice']['monitor']['gainDb']
        assert result['switched']['song'] == 'Voice monitor second' and result['on']['song'] == 'Voice monitor fixture'
        assert result['on']['playback']['playing'] is True
        catalog = result['catalog']
        assert catalog['chip']['visible'] and catalog['chip']['delay'] and not catalog['strip']['speaker'], catalog
        assert catalog['voice']['monitor']['on'] and catalog['voice']['monitor']['generation'] == generation, catalog
        stopped = result['stopped']
        assert stopped['voice']['monitor']['on'] is False and stopped['chip']['visible'] is False, stopped['chip']
        assert not stopped['strip']['fader'], 'the fader stays after the monitor stopped'
        print('PASS strip: Speaker and level in the strip, kept across Settings and a song switch, stopped from the chip')

    if which in ('platform', 'all'):
        extra = {'SINGZ_GPUI_VOICE_PLATFORM': 'other'} if mac else {}
        result, rows, _ = launch(root, 'platform', 'platform', proxy=mac, extra=extra, timeout=60)
        snap, view = result['snapshot'], result['snapshot']['view']
        assert snap['buffer']['view']['enabled'] is False and view['enabled'] is False, result
        assert view['reason'] == 'platform' and view['reasonText'], view
        assert any(n['id'] == 'settings-buffer-unsupported' and n['text'] for n in snap['buffer']['view']['notes']), snap['buffer']['view']['notes']
        assert result['bufferControlDrawn'] is True
        sent = verbs(rows)
        assert not [v for v in sent if v.startswith(('monitor-', 'buffers'))], f'a disabled control sent {sent}'
        print('PASS platform: disabled Speaker and buffer select with typed text, nothing sent')

    if which in ('negative', 'all') and mac and legacy:
        # Today's flow: the retired Settings "Start monitor" parks playback and takes the input.
        # The same assertions, over the same proxy, must reject it.
        old = out / 'negative'
        old.mkdir(parents=True, exist_ok=True)
        old_library = root / 'library-negative'
        old_library.mkdir()
        old_project = old_library / 'Old monitor fixture'
        shutil.copytree(fixture_project, old_project)
        assert old_project.resolve().parent == old_library and (old_project / 'project.json').is_file()
        fixture_wav = root / 'microphone.wav'
        tone(fixture_wav, 16000, 1)
        log = old / 'helper-commands.jsonl'
        log.write_text('')
        helper = legacy.with_name('singz-gpui-audio')
        wrapper = root / 'audio-helper-negative'
        wrapper.write_text(PROXY.format(python=sys.executable, log=str(log), helper=str(helper)))
        wrapper.chmod(0o700)
        env = {k: v for k, v in os.environ.items() if not k.startswith('SINGZ_')}
        env.update(SINGZ_MUTE='1', SINGZ_NO_SYNC='1', SINGZ_NO_SYSTEM_ENGINES='1', SINGZ_GPUI_BACKGROUND='1', SINGZ_GPUI_CONFIG_DIR=str(root / 'config-negative'),
            SINGZ_GPUI_PROJECTS_ROOT=str(old_library), SINGZ_GPUI_TEST_PROJECT=str(old_project),
            SINGZ_GPUI_CAPTURE_FIXTURE=str(fixture_wav), SINGZ_GPUI_MONITOR_TEST=str(old),
            SINGZ_GPUI_MONITOR_OTHER_PROJECT=str(old_project), SINGZ_GPUI_AUDIO_HELPER=str(wrapper))
        with (old / 'app.log').open('w') as app_log:
            child = subprocess.Popen([str(legacy)], env=env, stdout=app_log, stderr=subprocess.STDOUT)
            try:
                child.wait(timeout=120)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)
        active_file = old / 'header-monitor-active.state.json'
        assert active_file.is_file(), 'the park flow never reached monitoring: ' + (old / 'app.log').read_text()[-2000:]
        active = json.loads(active_file.read_text())
        rows = [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        synthetic = {'before': {'position': active['position'], 'epoch': 0, 'graphGeneration': 0},
                     'during': {'playing': active['playing'], 'parked': active['parked'], 'position': active['position'], 'epoch': 0, 'graphGeneration': 0}}
        failures = {}
        for check in (no_park, keeps_advancing):
            try:
                check(synthetic, rows)
            except AssertionError as error:
                failures[check.__name__] = str(error)
        assert set(failures) == {'no_park', 'keeps_advancing'}, f'the park flow must fail both the no-park and the playhead assertions: {failures}'
        (out / 'negative-control.txt').write_text('The old park flow fails the WP5 assertions, as it must:\n' + ''.join(f'  {k}: {v}\n' for k, v in failures.items()))
        print('PASS negative control: the park flow is rejected:', failures)

(out / 'fixture.json').write_text(json.dumps({'appSha256': sha(app), 'platform': platform.platform(), 'muted': True,
    'helper': 'fake host behind a logging proxy', 'hardwareMonitoringQualified': False}, indent=2))
print('PASS: native voice monitor UI', which)
