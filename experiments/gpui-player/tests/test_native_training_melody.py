"""Hidden Melody setup, native cue and pitch replay, durable results, and profile relaunch."""
import argparse
import json
import math
import os
from pathlib import Path
import platform
import struct
import subprocess
import sys
import tempfile
import wave

sys.dont_write_bytecode = True
from test_native_training_keyboard import foreground, run_observed, sha


def read(path):
    return json.loads(path.read_text())


def run_setup_only(app, out, env):
    # These cases deliberately do not start a reference or capture owner.
    # The inventory probe is a short-lived subprocess, not a playback stream.
    before = foreground()
    log = out / 'app.log'
    with log.open('w') as stream:
        completed = subprocess.run([str(app)], env=env, stdout=stream, stderr=subprocess.STDOUT, timeout=45)
    after = foreground()
    (out / 'foreground.json').write_text(json.dumps({'before': before, 'after': after}, indent=2))
    assert completed.returncode == 0, log.read_text()
    assert before.get('available') and before == after, (before, after)


def make_pcm(path):
    # The seed is selected by the real Start action. In this range the first
    # grade can only request C4, D4 or E4. Cycle through those pitches long
    # enough to earn each ordered lock, with silence at each transition.
    rate = 16000
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        for midi in (60, 62, 64):
            hz = 440 * 2 ** ((midi - 69) / 12)
            audio.writeframes(b''.join(
                struct.pack('<h', int(8000 * math.sin(i * math.tau * hz / rate)))
                for i in range(rate)
            ) + bytes(rate // 5 * 2))


def validate_home(out):
    from PIL import Image

    home = read(out / 'home.json')
    assert home['label'] == 'Melody' and home['description'] == (
        'Listen to the whole melody, then sing the notes in order. Take your time — rhythm is not scored.'
    ), home
    x, y, w, h = home['cueBounds']
    k = home['scale']
    with Image.open(out / 'home.png') as capture:
        image = capture.convert('RGB')
        ink = [(col, row)
               for col in range(round(x * k), round((x + w) * k))
               for row in range(round(y * k), round((y + h) * k))
               for r, g, b in [image.getpixel((col, row))]
               if r >= 230 and 100 <= g <= 185 and b <= 85]
        assert ink and max(row for _, row in ink) - min(row for _, row in ink) > 15 * k, home
        left_foot = max(row for col, row in ink if col < (x + w / 4) * k)
        right_step = max(row for col, row in ink if col >= (x + 3 * w / 4) * k)
        assert left_foot - right_step > 10 * k, home


def validate_grid(out, tag, matched):
    from PIL import Image

    grid = read(out / f'{tag}.grid.json')
    notes, dots, rows = grid['targetMidi'], grid['dots'], grid['rows']
    assert grid['matchedCount'] == matched and len(notes) == len(dots) == 3, grid
    assert len(rows) == max(notes) - min(notes) + 3, grid
    assert grid['intervals'] == [None] + [b - a for a, b in zip(notes, notes[1:])], grid
    assert grid['viewport'] == [1060, 640], grid
    row_labels, interval_labels, note_labels = (grid[key] for key in ('rowLabels', 'intervalLabels', 'noteLabels'))
    assert len(set(notes)) <= len(row_labels) <= len(rows), grid
    assert len(interval_labels) == len(notes) - 1, grid
    assert len(note_labels) == len(notes), grid
    # Each label is a single line whose line height equals its font size.
    labels = row_labels + interval_labels + note_labels
    assert all(width > 0 and abs(height - 9.0) <= 0.1 for _, _, width, height in labels), grid
    assert all(a[1] < b[1] for a, b in zip(rows, rows[1:])), grid
    assert all(a[0] < b[0] for a, b in zip(dots, dots[1:])), grid
    fx, fy, fw, fh = grid['figure']
    assert 0 < fx < fx + fw <= grid['viewport'][0] and 52 <= fy < fy + fh <= grid['viewport'][1], grid
    interval_center = fy + 15.5 * fw / 568
    assert all(abs(y + height / 2 - interval_center) <= 0.1 for _, y, _, height in interval_labels), grid
    assert all(rows[-1][1] < y and y + height <= fy + fh for _, y, _, height in note_labels), grid

    def close(color, expected):
        return all(abs(a - b) <= 5 for a, b in zip(color, expected))

    with Image.open(out / f'{tag}.png') as capture:
        image = capture.convert('RGB')
        scale = grid['scale']
        for i, (x, y, w, h) in enumerate(dots):
            midi = notes[i]
            row = rows[max(notes) + 1 - midi]
            assert abs(y + h / 2 - row[1]) <= 1, (grid, i)
            # Sample inside the painted circle, clear of the matched tick.
            sample = .12 if i < matched else .5
            color = image.getpixel((round((x + w * sample) * scale), round((y + h / 2) * scale)))
            expected = (255, 206, 69) if i < matched else (53, 44, 37)
            assert close(color, expected), (tag, i, color, expected)
        if matched == 0:
            x, y, w, _ = grid['ring']
            assert x < dots[grid['active']][0] and x + w > sum(dots[grid['active']][::2]), grid
            # GPUI's bounds probe measures the content box, so the 2 px
            # ring border is just outside its top edge.
            colors = [image.getpixel((round((x + w / 2) * scale), round(y * scale) + d))
                      for d in range(-round(2 * scale), 1)]
            assert any(close(color, (255, 177, 45)) for color in colors), (grid, colors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('out', type=Path)
    args = parser.parse_args()
    if platform.system() != 'Darwin':
        parser.error('This hidden accessibility and native-helper journey requires macOS')
    app, out = args.app.resolve(strict=True), args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    assert not any(out.iterdir()), 'Use a fresh output directory'
    app_hash = sha(app)
    with tempfile.TemporaryDirectory(prefix='singz-training-melody-') as name:
        root = Path(name)
        for folder in ('prefs', 'blocked-prefs', 'library', 'cache', 'tmp'):
            (root / folder).mkdir()
        pcm = root / 'c-d-e.wav'
        make_pcm(pcm)
        # Inventory must describe the fixture input even on a host without
        # microphones. The shared helper still reads the supplied PCM for pitch.
        helper = app.with_name('singz-gpui-audio')
        fixture_helper = root / 'fixture-audio'
        fixture_helper.write_text(
            f'#!{sys.executable}\n'
            'import os, sys\n'
            'args = sys.argv[1:]\n'
            'if args == ["--devices"]: args.insert(0, "--test-fake-host")\n'
            f'os.execv({str(helper)!r}, [{str(helper)!r}, *args])\n'
        )
        fixture_helper.chmod(0o700)
        catalog = root / 'catalog.json'
        catalog.write_text(json.dumps({'flavor': 'linux', 'entries': []}))
        profile = {'formatVersion': 1, 'preferences': {
            'formatVersion': 2, 'tonicPc': 0, 'keyMode': 'major', 'exercise': 'note',
            'length': 1, 'range': {'lowMidi': 60, 'highMidi': 64}, 'notation': 'note-names',
            'taskMode': 'identify', 'direction': 'both', 'intervalSizes': [2, 3, 4, 5, 6, 7, 8],
            'chordDegrees': [1, 2, 3, 4, 5, 6, 7],
        }}
        for prefs in ('prefs', 'blocked-prefs'):
            (root / prefs / 'training-preferences.json').write_text(json.dumps(profile))
        env = {k: v for k, v in os.environ.items() if not k.startswith('SINGZ_')}
        env.update(
            SINGZ_MUTE='1', SINGZ_NO_SYNC='1', SINGZ_NO_SYSTEM_ENGINES='1',
            SINGZ_GPUI_BACKGROUND='1', SINGZ_LANG='en',
            SINGZ_GPUI_PROJECTS_ROOT=str(root / 'library'), SINGZ_GPUI_MODEL_FIXTURE=str(catalog),
            SINGZ_PACK_DIR=str(root / 'missing-pack'), SINGZ_MODELS_DIR=str(root / 'missing-models'),
            SINGZ_LLAMA_SERVER=str(root / 'missing-llama'), SINGZ_CRISPASR=str(root / 'missing-crispasr'),
            SINGZ_GPUI_CAPTURE_FIXTURE=str(pcm), TMPDIR=str(root / 'tmp'),
            XDG_CACHE_HOME=str(root / 'cache'), HF_HOME=str(root / 'cache/huggingface'),
        )
        for mode in ('practice', 'blocked', 'restore'):
            artifacts = out / mode
            artifacts.mkdir()
            preferences = root / 'prefs' / 'training-preferences.json'
            if mode == 'restore':
                saved = read(preferences)
                assert saved['preferences']['taskMode'] == 'imitate', saved
                # Exercise the stale task that could be stored by the
                # deferred-Melody presentation before this port.
                saved['preferences']['taskMode'] = 'find'
                preferences.write_text(json.dumps(saved))
            attempt = dict(env,
                SINGZ_GPUI_TRAINING_MELODY_TEST=mode,
                SINGZ_GPUI_TRAINING_KEYBOARD_TEST=str(artifacts),
                SINGZ_GPUI_CONFIG_DIR=str(root / ('blocked-prefs' if mode == 'blocked' else 'prefs')),
                SINGZ_GPUI_AUDIO_HELPER=str(fixture_helper),
            )
            if mode == 'blocked':
                attempt['SINGZ_GPUI_AUDIO_HELPER'] = str(root / 'missing-audio')
            if mode == 'practice':
                # The shared helper supplies PCM replay, verified in the native response UI.
                run_observed(app, artifacts, attempt, 90, expect_input_helper=False)
            else:
                run_setup_only(app, artifacts, attempt)
            validate_home(artifacts)
            if mode == 'practice':
                assert read(root / 'prefs/training-controls.json')['volume'] == 0.65
                validate_grid(artifacts, 'respond', 0)
                validate_grid(artifacts, 'first-lock', 1)
                summary = read(artifacts / 'summary.json')
                assert summary['phase'] == 'Summary' and summary['acknowledgement']['kind'] == 'melody', summary
                assert summary['acknowledgement']['good'] and '1' in summary['summary']['heading'], summary
                files = list((root / 'prefs' / 'training-receipts').glob('*.json'))
                assert len(files) == 1, files
                receipt = read(files[0])
                assert receipt['exercise'] == 'melody' and receipt['aggregate']['byExercise']['melody']['onTarget'] == 1, receipt
                assert receipt['aggregate']['attempts'] == 1, receipt
                (artifacts / 'receipt.json').write_text(json.dumps(receipt, indent=2))
                history = read(artifacts / 'history.tree.json')
                assert any(
                    node['aria'].get('label') == 'C major · Melody'
                    for node in history['nodes'].values()
                ), 'Rendered session history is missing the localized Melody name'
            if mode == 'blocked':
                state = read(artifacts / 'blocked.state.json')
                assert state['practice'] is None and not state['micIntent'] and state['capture']['phase'] == 'Off', state
                assert not list((root / 'blocked-prefs' / 'training-receipts').glob('*.json'))
            if mode == 'restore':
                assert read(preferences)['preferences']['taskMode'] == 'imitate'
        assert sha(app) == app_hash
        (out / 'fixture.json').write_text(json.dumps({'appSha256': app_hash, 'pcmSha256': sha(pcm)}, indent=2))
    print('PASS: hidden Melody Home, keyboard setup, microphone gate, native grid and result, history and profile relaunch')


if __name__ == '__main__':
    main()
