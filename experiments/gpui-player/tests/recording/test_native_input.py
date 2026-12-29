"""Shared audio helper CREPE/stop protocol, with optional authorized hardware.

Run: python3 test_native_input.py AUDIO_HELPER EVIDENCE_DIR [--hardware]
"""
import json
import math
import os
from pathlib import Path
import queue
import struct
import subprocess
import sys
import tempfile
import threading
import time
import wave

exe, out = (Path(arg).resolve() for arg in sys.argv[1:3])
out.mkdir(parents=True, exist_ok=True)


def check(args, hardware):
    child = subprocess.Popen([str(exe), *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             text=True, encoding='utf-8', env={**os.environ, 'SINGZ_MUTE': '1'})
    replies = queue.Queue()

    def copy_replies():
        try:
            for line in child.stdout:
                replies.put(json.loads(line))
        finally:
            replies.put(None)

    threading.Thread(target=copy_replies, daemon=True).start()

    def read():
        value = replies.get(timeout=10)
        assert value and value['protocol'] == 1 and value['voice'] == 1 and value['ok'], value
        assert not value['monitorActive'], value
        return value

    def command(line, tagged=True):
        child.stdin.write(line + '\n')
        child.stdin.flush()
        value = read()
        if tagged:
            assert value['voiceCommand'] == line.split()[0], (line, value)
        return value

    try:
        initial = read()
        assert not initial['captureArmed'], initial
        permission = command('mic-permission')['permission']
        if not hardware:
            assert permission == 'granted'
            assert command('mic-permission request-async')['permission'] == 'granted'
        if hardware and permission != 'granted':
            command('quit', tagged=False)
            assert child.wait(timeout=5) == 0
            return {'qualified': False, 'permission': permission,
                    'reason': 'No existing microphone authorization; no prompt was requested'}
        first = command('capture-begin 7001 - 0 passive')
        assert first['generation'] == 7001 and first['captureArmed'], first
        before = command('capture-stats')
        frames = []
        begin = time.monotonic()
        while time.monotonic() - begin < 2:
            time.sleep(.05)
            frames.append(command('capture-stats'))
        last = frames[-1]
        pitch = last['pitch']
        assert pitch['sequence'] > 10 and last['overruns'] == 0, last
        assert all(f['state'] == 'running' and f['ownershipGeneration'] == 7001
                   and f['physicalOutputReleased'] for f in frames)
        if not hardware:
            assert abs(pitch['frequency'] - 220) < 5 and pitch['clarity'] > .5 and pitch['rms'] > .1, last
            assert last['fixture'] and pitch['detector'] == 'crepe-tiny', last
            assert 0 < pitch['ageMs'] < 500, last
        elapsed = time.monotonic() - begin
        stopped = command('capture-end 7001')
        assert not stopped['captureArmed'] and child.poll() is None, stopped
        idle = command('capture-stats')
        assert idle['armUsers'] == 0 and idle['pitch'] == {}, idle
        command('quit', tagged=False)
        assert child.wait(timeout=5) == 0
        return {'hardware': hardware, 'qualified': hardware, 'deviceUid': first['deviceUid'],
                'frames': pitch['sequence'], 'overruns': last['overruns'], 'frequencyHz': pitch['frequency'],
                'nativeProcessCpuOneCorePercent': (last['cpuSeconds']-before['cpuSeconds'])/elapsed*100,
                'lastInferenceMs': pitch['inferenceMs'], 'stopReleasedCapture': True,
                'audioHelperSurvivedStop': True, 'stoppedAndExited': True}
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
        child.stdin.close()
        child.stdout.close()


with tempfile.TemporaryDirectory(prefix='singz-input-protocol-') as folder:
    fixture = Path(folder) / 'tone.wav'
    with wave.open(str(fixture), 'wb') as audio:
        audio.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        audio.writeframes(b''.join(struct.pack('<h', int(8000*math.sin(i*math.tau*220/16000))) for i in range(16000)))
    result = {'nativePcmFixture': check(['--test-capture-fixture', str(fixture)], False),
              'hardware': {'qualified': False}}
    if '--hardware' in sys.argv[3:]:
        result['hardware'] = check([], True)
    (out / 'result.json').write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))
