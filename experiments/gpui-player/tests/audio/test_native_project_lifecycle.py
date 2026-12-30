#!/usr/bin/env python3
"""macOS-only real helper/fake host: lifetime, PCM, cue continuity and idle cost.

Live heap evidence requires the helper's macOS malloc_zone_statistics probe.

Usage: python3 test_native_project_lifecycle.py HELPER OUT --baseline BASELINE_JSON
Only generated tones reach the fake backend. No physical output or user profile.
"""
import argparse
import json
import math
import os
from pathlib import Path
import select
import struct
import subprocess
import tempfile
import time
import wave


class Helper:
    def __init__(self, path, *, decoded=False, fail_project_prepare=False):
        environment = dict(os.environ)
        environment.pop('SINGZ_MUTE', None)  # Fake host only: PCM must contain the marker.
        arguments = [str(path), '--test-fake-host'] + (['--no-stream-lanes'] if decoded else [])
        if fail_project_prepare:
            arguments.append('--test-fail-project-prepare-once')
        self.child = subprocess.Popen(arguments, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, env=environment)
        self.buffer = b''
        self.startup = self.read()

    def read(self):
        deadline = time.monotonic() + 10
        while b'\n' not in self.buffer:
            remaining = deadline - time.monotonic()
            assert remaining > 0 and select.select([self.child.stdout], [], [], remaining)[0], 'helper reply deadline'
            chunk = os.read(self.child.stdout.fileno(), 65536)
            assert chunk, f'helper exited: {self.child.poll()}'
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b'\n', 1)
        return json.loads(line)

    def command(self, command, accepted=True):
        self.child.stdin.write((command + '\n').encode())
        self.child.stdin.flush()
        result = self.read()
        assert result['ok'] == accepted, (command, result.get('error'))
        assert 'loadId' in result and 'graphGeneration' in result
        return result

    def quit(self):
        started = time.monotonic()
        self.child.stdin.write(b'quit\n')
        self.child.stdin.flush()
        self.child.wait(timeout=.750)
        elapsed = (time.monotonic() - started) * 1000
        assert self.child.returncode == 0 and elapsed <= 750
        return elapsed

    def close(self):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait(timeout=5)


def tone(path, hz):
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((1, 2, 48000, 0, 'NONE', ''))
        audio.writeframes(b''.join(struct.pack('<h', round(5000 * math.sin(i * math.tau * hz / 48000)))
                                   for i in range(48000)) * 4)


def magnitude(samples, hz):
    count = len(samples)
    assert count >= 1024, 'missing rendered PCM'
    real = sum(value * math.cos(i * math.tau * hz / 48000) for i, value in enumerate(samples))
    imag = sum(value * math.sin(i * math.tau * hz / 48000) for i, value in enumerate(samples))
    return 2 * math.hypot(real, imag) / count


def stats(pid):
    rss, clock = subprocess.check_output(['ps', '-p', str(pid), '-o', 'rss=,time='], text=True, timeout=10).split()
    minutes, seconds = clock.split(':')
    return {'rssKiB': int(rss), 'cpuSeconds': int(minutes) * 60 + float(seconds)}


def begin(helper, epoch, lane, path):
    receipt = helper.command(f'project-begin {epoch} 1 0 1')
    assert receipt['loadId'] == epoch
    helper.command(f'project-lane {lane.encode().hex()} {str(path).encode().hex()}')
    return receipt


def project_switch(helper, epoch, paths, pid):
    slot = epoch % 2
    frequencies = [440, 880]
    lane = ['first', 'second'][slot]
    receipt = begin(helper, epoch, lane, paths[slot])
    assert receipt['graphGeneration'] == 0 and receipt['laneIds'] == [], 'old generation survived Begin'
    prepared = helper.command('project-apply')
    assert prepared['laneIds'] == [lane] and prepared['graphGeneration'] > 0
    helper.command('play')
    time.sleep(.15)
    status = helper.command('status')
    assert helper.child.pid == pid and helper.child.poll() is None
    assert status['laneIds'] == [lane] and status['loadId'] == epoch
    new = magnitude(status['testOutputSamples'], frequencies[slot])
    old = magnitude(status['testOutputSamples'], frequencies[1 - slot])
    assert new > .05 and old < .005, f'old marker rendered after switch {epoch}: {old}, new={new}'
    heap = {key: status[key] for key in ('testHeapBlocks', 'testHeapBytes', 'testHeapReserved') if key in status}
    return dict(stats(pid), epoch=epoch, pid=pid, newMarker=new, oldMarker=old,
                graphGeneration=status['graphGeneration'], streamed=status['lanes'][0]['streamed'], **heap)


def assert_live_heap_constant(rows):
    assert rows, 'missing heap samples'
    for field in ('testHeapBytes', 'testHeapBlocks'):
        assert all(field in row for row in rows), f'missing fake-host heap field: {field}'
        assert len({row[field] for row in rows}) == 1, f'live heap changed: {field}'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('helper', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--cue-only', action='store_true')
    parser.add_argument('--no-stream-lanes', action='store_true')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    helper = Helper(args.helper.resolve(), decoded=args.no_stream_lanes)
    pid = helper.child.pid
    result = {'pid': pid, 'switches': [], 'baseline': json.loads(args.baseline.read_text())}
    try:
        assert helper.startup['loadId'] == 0 and helper.startup['graphGeneration'] == 0
        assert helper.startup['trainingOnly'] and not helper.startup['laneIds']
        if not args.cue_only:
            before = stats(pid)
            idle_start = time.monotonic()
            time.sleep(10)
            after = stats(pid)
            cpu = (after['cpuSeconds'] - before['cpuSeconds']) / (time.monotonic() - idle_start) * 100
            result['idle'] = dict(after, cpuPercent=cpu, seconds=time.monotonic() - idle_start)
            assert cpu < .1, result['idle']
            assert after['rssKiB'] <= result['baseline']['samples'][-1]['rssKiB'] + 2048, result['idle']
        with tempfile.TemporaryDirectory(prefix='singz-project-lifecycle-') as temporary:
            root = Path(temporary)
            paths = [root / 'first.wav', root / 'second.wav']
            frequencies = [440, 880]
            for path, hz in zip(paths, frequencies):
                tone(path, hz)
            if not args.cue_only:
                for epoch in range(1, 21):
                    result['switches'].append(project_switch(helper, epoch, paths, pid))
                rss = [row['rssKiB'] for row in result['switches']]
                assert rss[19] - rss[1] <= 8192, rss
                # Owner-approved: allocator residency can warm while live
                # ownership must be exactly constant, with both fields present.
                assert_live_heap_constant(result['switches'][-10:])
            begin(helper, 21, 'cancelled', paths[0])
            helper.command('project-cancel 21')
            helper.command('project-apply', accepted=False)
            begin(helper, 22, 'winner', paths[1])
            helper.command('project-cancel 21', accepted=False)
            assert helper.command('project-apply')['laneIds'] == ['winner']
            helper.command('play')
            # A sustained synthetic cue keeps the output alive. The old song's
            # 880 Hz marker must disappear during Begin, before candidate apply.
            helper.command('cue-timed 1 3 1 3 0 0 0 0 .01 .01 .5 1 0 0 1 60')
            time.sleep(.15)
            initial = helper.command('status')
            assert initial['cueActive']
            begin(helper, 23, 'new-song', paths[0])
            time.sleep(.12)
            during = helper.command('status')
            assert magnitude(during['testOutputSamples'], 880) < .005, 'old marker survived project unload'
            helper.command('project-apply')
            time.sleep(.12)
            final = helper.command('status')
            result['cueSnapshots']=[{k:v[k] for k in ('testOutputOpens','testSilentBlocks','testRenderedFrames','cueActive')} for v in (initial,during,final)]
            assert final['cueActive'] and final['cueGeneration'] == initial['cueGeneration']
            assert final['testOutputOpens'] == initial['testOutputOpens'], 'cue output reopened on switch'
            assert final['testSilentBlocks'] == initial['testSilentBlocks'], 'cue gap during switch'
            result['cue'] = {key: final[key] for key in ('cueGeneration', 'testOutputOpens', 'testSilentBlocks')}
            helper.command('cue-cancel 1')
            helper.command('project-unload 23')
            idle = helper.command('status')
            assert idle['trainingOnly'] and idle['graphGeneration'] == 0 and not idle['laneIds']
        result['quitMs'] = helper.quit()
        result['durationSeconds'] = time.monotonic() - started
        (args.out / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
        print(json.dumps({key: value for key, value in result.items() if key not in ('switches', 'baseline')}, indent=2))
    finally:
        result['durationSeconds'] = time.monotonic() - started
        (args.out / 'partial.json').write_text(json.dumps(result, indent=2) + '\n')
        helper.close()


if __name__ == '__main__':
    main()
