"""Native default-output churn with an explicit fake provider; never changes OS devices."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import selectors
import struct
import subprocess
import tempfile
import time
import wave

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('helper', type=Path)
parser.add_argument('out', type=Path)
parser.add_argument('--case', help='Run one named fake-host case')
parser.add_argument('--check-real-guard', action='store_true', help='Check rejection in a real empty session, without opening a stream')
args = parser.parse_args()
helper, out = args.helper.resolve(), args.out.resolve()
out.mkdir(parents=True, exist_ok=False)
records = []


def run(source, selected=None, trigger='play', name='default-play', saved_missing=False):
    if args.case and args.case != name:
        return
    options = ['--test-fake-host']
    options += [] if selected is None else ['--output', selected]
    with (out / (name + '.stderr.log')).open('w') as stderr:
        child = subprocess.Popen([str(helper), *options],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True,
            env={**os.environ, 'SINGZ_MUTE': '1'})
        selector = selectors.DefaultSelector()
        selector.register(child.stdout, selectors.EVENT_READ)
        try:
            def reply(command=None, ok=True):
                if command:
                    child.stdin.write(command + '\n')
                    child.stdin.flush()
                assert selector.select(10), f'Native reply timed out: {command}'
                value = json.loads(child.stdout.readline())
                records.append({'case': name,
                                'command': command, 'status': value})
                assert value['protocol'] == 1 and value['ok'] == ok, value
                assert value['masterGain'] == 0, 'Mute was bypassed'
                return value

            def running():
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    value = reply('status')
                    if value['playing'] and value['position'] > .45 and (not saved_missing or not value['countingIn']):
                        return value
                    time.sleep(.01)
                raise AssertionError(value)

            initial = reply()
            assert initial['trainingOnly'] and initial['graphGeneration'] == 0 and not initial['laneIds'], initial
            original = initial['outputUid']
            assert original == 'singz:fake-duplex', initial
            assert [d['uid'] for d in initial['deviceInventory']['devices']] == [original]
            if source is not None:
                reply('project-begin 1 1 0 1')
                reply('project-lane ' + 'vocals'.encode().hex() + ' ' + str(source).encode().hex())
                prepared = reply('project-apply')
                if saved_missing:
                    assert prepared['outputUid'] == original and prepared['selectedOutput'] == selected and prepared['outputFallback']
                reply('lane 0 0.3 1 0')
                reply('loop 0.2 6')
                reply('rate 0.8 2')
                reply('met-begin 0 0 0.5 0 4 0 4 0')
                reply('met-beats 0 4 0 1 2 3')
                reply('met-apply')
                reply('seek 0.5')
            if name == 'saved-missing-swap-failure':
                reply('region 0.2 6 1')
                reply('play-flat')
                reply('test-default alternate')
                reply('test-fail-output-swap')
                before = running()
                reconciling = reply('route-reconcile')
                assert reconciling['state'] == before['state'], reconciling
                assert abs(reconciling['position'] - before['position']) < .12, (before, reconciling)
                rolled_back = running()
                assert rolled_back['outputUid'] == rolled_back['serviceOutputUid'] == original, rolled_back
                assert rolled_back['outputFallback'] and rolled_back['selectedOutput'] == selected, rolled_back
                assert rolled_back['playing'] and rolled_back['transportState'] == before['transportState'], rolled_back
                assert rolled_back['testOutputOpens'] == before['testOutputOpens'] + 2, (before, rolled_back)
                assert abs(rolled_back['position'] - before['position']) < .12, (before, rolled_back)
                for key in ('playbackRate', 'transpose', 'masterGain', 'referenceGain', 'looping',
                            'loopStart', 'loopEnd', 'regionEnabled', 'regionStart', 'regionEnd',
                            'regionStopArmed', 'laneSetRevision'):
                    assert rolled_back[key] == before[key], (key, before, rolled_back)
                for key in ('id', 'gain', 'muted', 'solo'):
                    assert rolled_back['lanes'][0][key] == before['lanes'][0][key], (key, before, rolled_back)
                reply('route-reconcile')
                skipped = reply('status')
                for key in ('outputUid', 'graphGeneration', 'testOutputOpens'):
                    assert skipped[key] == rolled_back[key], (key, rolled_back, skipped)
                deadline = time.monotonic() + 5
                while True:
                    advancing = reply('status')
                    assert advancing['playing'] and advancing['outputUid'] == original, advancing
                    if advancing['position'] > before['position'] + .05:
                        break
                    assert time.monotonic() < deadline, advancing
                    time.sleep(.01)
                reply('test-default original')
                reply('route-reconcile')
                assert reply('status')['testOutputOpens'] == skipped['testOutputOpens']
                reply('test-default alternate')
                reply('route-reconcile')
                retried = running()
                assert retried['outputUid'] == selected and not retried['outputFallback'] and retried['playing'], retried
                assert retried['testOutputOpens'] > skipped['testOutputOpens'], retried
                child.stdin.write('quit\n')
                child.stdin.flush()
                assert child.wait(timeout=10) == 0
                return
            if saved_missing:
                assert initial['selectedOutput'] == selected and initial['outputFallback']
                if source is None:
                    cue = reply(trigger)
                    assert cue['cueActive'] and cue['outputUid'] == cue['serviceOutputUid'] == original
                    assert cue['selectedOutput'] == selected and cue['outputFallback']
                else:
                    reply('met-begin 1 1 0.5 0 4 0 8 2')
                    reply('met-beats 0 8 0 0.25 0.5 0.75 1 1.25 1.5 1.75')
                    reply('met-bars 0 2 0 4')
                    reply('met-apply')
                    reply('play')
                    def count_in():
                        wait_until = time.monotonic() + 5
                        while True:
                            status = reply('status')
                            if status['countingIn']:
                                return status
                            assert time.monotonic() < wait_until, status
                            time.sleep(.01)
                    counting = count_in()
                    assert counting['outputUid'] == original and counting['outputFallback']
                    switch_during_count_in = name == 'saved-missing-return-during-count-in'
                    if not switch_during_count_in:
                        running()
                    reply('test-default alternate')
                    restored = reply('route-reconcile')
                    assert restored['outputUid'] == restored['selectedOutput'] == selected and not restored['outputFallback']
                    if switch_during_count_in:
                        restored = count_in()
                        assert restored['outputUid'] == selected and restored['playbackRate'] == .8, restored
                        assert restored['countInHeard']['landingSeconds'] == counting['countInHeard']['landingSeconds'], (counting, restored)
                    running()
                    reply('test-default original')
                    fallback = reply('route-reconcile')
                    assert fallback['outputUid'] == original and fallback['selectedOutput'] == selected and fallback['outputFallback']
                    running()
                    refused = reply('output ' + b'just-disconnected'.hex(), ok=False)
                    assert refused['playing'] and refused['outputUid'] == original and refused['selectedOutput'] == selected
                    reply('test-default alternate')
                    reply('route-reconcile')
                    before_loss = running()
                    lost = reply('test-output-loss')
                    assert lost['baseHostState'] == 4 and lost['outputUid'] == selected
                    refused = reply('route-reconcile', ok=False)
                    after = reply('status')
                    assert not after['playing'] and after['outputUid'] == selected and not after['outputFallback']
                    assert refused['error'] == 'Native output stopped unexpectedly'
                    assert after['testOutputOpens'] == before_loss['testOutputOpens']
                child.stdin.write('quit\n')
                child.stdin.flush()
                child.wait(timeout=10)
                assert child.returncode == 0
                return
            before = reply('status')
            if source is not None:
                deadline = time.monotonic() + 5
                while before['seekCount'] == 0 or abs(before['position'] - .5) >= .01:
                    assert time.monotonic() < deadline, before
                    time.sleep(.01)
                    before = reply('status')
            for invalid in ['test-default invalid', 'test-default alternate extra']:
                assert reply(invalid, ok=False)['outputUid'] == original
            reply('test-default alternate')
            changed = reply(trigger)
            expected = 'singz:fake-new-default' if selected is None else original
            assert changed['outputUid'] == expected, changed
            if source is not None:
                assert abs(changed['position'] - before['position']) < .12, (before, changed)
            if selected is None:
                assert 'deviceInventory' in changed, 'Implicit default route omitted its capability snapshot'
                inventory = changed['deviceInventory']
                assert inventory['defaultOutputUid'] == expected
                assert any(d['uid'] == expected and d['outputChannels'] > 0 and d['sampleRate'] == 44100 for d in inventory['devices'])
                assert changed['sampleRate'] == 44100, changed
            else:
                assert 'deviceInventory' not in changed, 'Unchanged explicit route enumerated devices'
            if trigger == 'play':
                active = running()
            else:
                deadline = time.monotonic() + 5
                while True:
                    active = reply('status')
                    if active['baseHostState'] == 2 and active['baseCallbacks'] > 0:
                        break
                    assert time.monotonic() < deadline, active
                    time.sleep(.01)
                assert not active['playing'], active
                if trigger.startswith('cue '):
                    assert active['cueGeneration'] == 1 and int(active['cueStartHostNs']) > 0, active
            assert active['outputUid'] == expected
            for key in ['playbackRate', 'transpose', 'looping', 'loopStart', 'loopEnd', 'duration']:
                assert active[key] == before[key], (key, before[key], active[key])
            # Pre-existing before the main merge (reproduced at 5c310215):
            # met-preview reprepare stages its retained seek, changing the live
            # feeder counters. Compare every other lane field exactly.
            controls=lambda lanes:[{key:value for key,value in lane.items() if key not in ('stagedJumps','starvedBlocks')} for lane in lanes]
            assert controls(active['lanes'])==controls(before['lanes']), (before['lanes'],active['lanes'])
            assert all(lane['starvedBlocks']==0 and 0<=lane['stagedJumps']<=1 for lane in active['lanes']),active['lanes']
            assert active['laneSetRevision'] == before['laneSetRevision']
            for command in ['status', 'pause' if source is not None else 'cue-cancel 1', 'status']:
                assert 'deviceInventory' not in reply(command), 'Ordinary status/Pause enumerated devices'
            if selected is None:
                reply('test-default original')
                returned = reply(trigger.replace('cue 1 ', 'cue 2 '))
                assert returned['outputUid'] == original and returned['sampleRate'] == 48000, returned
                assert returned['deviceInventory']['defaultOutputUid'] == original
                assert [d['uid'] for d in returned['deviceInventory']['devices']] == [original]
                assert 'deviceInventory' not in reply('status')
            child.stdin.write('quit\n')
            child.stdin.flush()
            child.wait(timeout=10)
            assert child.returncode == 0
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            selector.close()
            (out / 'receipts.json').write_text(json.dumps(records, indent=2) + '\n')


with tempfile.TemporaryDirectory(prefix='singz-default-route-') as temporary:
    source = Path(temporary) / 'fixture.wav'
    with wave.open(str(source), 'wb') as audio:
        audio.setparams((1, 2, 48000, 0, 'NONE', 'not compressed'))
        audio.writeframes(struct.pack('<h', 2048) * (48000 * 8))
    run(source)
    run(source, selected='singz:fake-duplex', name='explicit-play')
    run(source, trigger='met-preview 1', name='default-preview')
    run(source, trigger='cue 1 0 .4 1 1 0 1 60', name='default-song-cue')
    run(None, trigger='cue 1 0 .4 1 1 0 1 60', name='default-training-cue')
    run(source, selected='singz:fake-new-default', name='saved-missing-play-and-loss', saved_missing=True)
    run(source, selected='singz:fake-new-default', name='saved-missing-return-during-count-in', saved_missing=True)
    run(source, selected='singz:fake-new-default', name='saved-missing-swap-failure', saved_missing=True)
    run(None, selected='singz:fake-new-default', trigger='cue 1 0 .4 1 1 0 1 60',
        name='saved-missing-training', saved_missing=True)
if args.check_real_guard:
    with (out / 'real-empty-guard.stderr.log').open('w') as stderr:
        child = subprocess.Popen([str(helper)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=stderr, text=True, env={**os.environ, 'SINGZ_MUTE': '1'})
        selector = selectors.DefaultSelector()
        selector.register(child.stdout, selectors.EVENT_READ)
        try:
            assert selector.select(10), 'Empty session did not reply'
            startup = json.loads(child.stdout.readline())
            assert startup['ok'] and startup['trainingOnly'] and startup['graphGeneration'] == 0, startup
            child.stdin.write('project-begin 1 1 0 0\nproject-apply\n');child.stdin.flush()
            assert selector.select(10), 'Empty Begin did not reply'
            begun=json.loads(child.stdout.readline());assert begun['ok'] and begun['loadId']==1, begun
            assert selector.select(10), 'Empty Apply did not reply'
            before = json.loads(child.stdout.readline())
            assert before['ok'] and before['emptyProject'] and before['physicalOutputReleased'] and before['baseCallbacks'] == 0, before
            child.stdin.write('test-default alternate\n');child.stdin.flush()
            assert selector.select(10), 'Guard check did not reply'
            after = json.loads(child.stdout.readline())
            assert not after['ok'] and after['outputUid'] == before['outputUid'], after
            assert after['physicalOutputReleased'] and after['baseCallbacks'] == 0, after
            (out / 'real-empty-guard.json').write_text(json.dumps({'before':before,'after':after},indent=2)+'\n')
            child.stdin.write('quit\n');child.stdin.flush();child.wait(timeout=10)
            assert child.returncode == 0
        finally:
            if child.poll() is None:child.kill();child.wait(timeout=5)
            selector.close()

assert records, f'Unknown fake-host case: {args.case}'
(out / 'result.json').write_text(json.dumps({'passed': True,
    'helperSha256': hashlib.sha256(helper.read_bytes()).hexdigest(),
    'nativeDecodeAndDsp': True, 'audioBackend': 'explicit fake only',
    'newDefaultSnapshot': True, 'explicitRouteRetained': True,
    'cases': sorted({r['case'] for r in records}), 'crossRate': [48000, 44100],
    'ordinaryStatusAndPauseNoInventory': True, 'realEmptyGuard': args.check_real_guard, 'hardwareHotplug': 'unqualified'}, indent=2) + '\n')
print('PASS: new-default capabilities, explicit-route retention, native mix/rate/loop and quiet status/Pause')
