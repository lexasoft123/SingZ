#!/usr/bin/env python3
"""ADR 0019 WP2 protocol/lifecycle acceptance using only native fake backends.

Usage: test_native_voice_helper.py HELPER OUT [--baseline-helper HELPER]
No real input, native device, permission request or audible output is used. The
master PCM probe explicitly unmutes only the --test-fake-host in-memory backend.
"""
from __future__ import annotations
import argparse
import json
import math
import os
from pathlib import Path
import select
import struct
import subprocess
import time
import wave

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "support"))
from native_test_process import kill_now


class Helper:
    def __init__(self, path: Path, *, muted=True, legacy=False, output=None):
        env = dict(os.environ, SINGZ_MUTE='1')
        if not muted:
            env.pop('SINGZ_MUTE', None)
        options = ['--test-fake-host'] if output is None else ['--test-fake-host', '--output', output]
        self.child = subprocess.Popen([str(path.resolve()), *options],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.buffer = b''
        self.legacy = legacy
        self.startup = self.read()
        assert legacy or self.startup.get('voice') == 1, self.startup
        assert self.startup['ok'] and self.startup['backendProvider'] == 'fake'

    def read(self):
        deadline = time.monotonic() + 10
        while b'\n' not in self.buffer:
            remaining = deadline-time.monotonic()
            assert remaining > 0 and select.select([self.child.stdout], [], [], remaining)[0], 'voice helper reply deadline'
            chunk = os.read(self.child.stdout.fileno(), 65536)
            assert chunk, f'voice helper EOF: {self.child.poll()}'
            self.buffer += chunk
            assert len(self.buffer) < 1024*1024, 'oversized voice reply'
        line, self.buffer = self.buffer.split(b'\n', 1)
        def unique(pairs):
            value={}
            for key,entry in pairs:
                assert key not in value, f'duplicate helper JSON field: {key}'
                value[key]=entry
            return value
        return json.loads(line,object_pairs_hook=unique)

    def command(self, text, accepted=True):
        self.child.stdin.write((text+'\n').encode()); self.child.stdin.flush()
        value = self.read()
        assert value['ok'] == accepted, (text, value)
        assert self.legacy or value.get('voice') == 1, value
        return value

    def close(self):
        if self.child.poll() is None:
            self.child.stdin.close()
            try:
                self.child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.child.kill(); self.child.wait(timeout=5)
                raise
        self.child.stdout.close()


def tone(path):
    with wave.open(str(path), 'wb') as f:
        f.setparams((1, 2, 48000, 0, 'NONE', 'uncompressed'))
        f.writeframes(struct.pack('<h', 4095)*(48000*3))


def load(h, epoch, source):
    h.command(f'project-begin {epoch} 1 0 1')
    h.command(f'project-lane {"song".encode().hex()} {str(source).encode().hex()}')
    return h.command('project-apply')


def pcm(path, rate=48000):
    with wave.open(str(path), 'rb') as f:
        assert f.getnchannels() == 1 and f.getsampwidth() == 2 and f.getframerate() == rate
        frames=f.getnframes(); data=f.readframes(frames)
        assert len(data) == frames*2 and frames > 0
        return frames


def stats(pid):
    rss, clock = subprocess.check_output(['ps','-p',str(pid),'-o','rss=,time='], text=True, timeout=10).split()
    minutes, seconds = clock.split(':')
    return dict(rssKiB=int(rss), cpuSeconds=int(minutes)*60+float(seconds))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('helper', type=Path); parser.add_argument('out', type=Path)
    parser.add_argument('--baseline-helper', type=Path)
    parser.add_argument('--master-only', action='store_true')
    parser.add_argument('--capture-contract-only', action='store_true')
    parser.add_argument('--file-contract-only', action='store_true')
    args=parser.parse_args(); args.out=args.out.resolve(); args.out.mkdir(parents=True,exist_ok=True)
    result={}; started=time.monotonic(); source=args.out/'song.wav'; tone(source)
    take_root=args.out/f'takes-{time.time_ns()}'; take_root.mkdir()
    def measure(name, fn):
        at=time.monotonic(); value=fn(); result[name]=dict(seconds=time.monotonic()-at, **value)
        print(json.dumps({name:result[name]}), flush=True)
    def file_command(*command, accepted=True):
        run = subprocess.run([str(args.helper.resolve()), *map(str, command)], capture_output=True,
                             env=dict(os.environ, SINGZ_MUTE='1'), timeout=10)
        assert len(run.stdout) <= 1024, run.stdout
        response = json.loads(run.stdout)
        assert (run.returncode == 0) == accepted and response['ok'] == accepted, response
        return response
    def conform():
        raw = take_root/'raw.wav'
        with wave.open(str(raw), 'wb') as f:
            f.setparams((1, 2, 48000, 0, 'NONE', 'uncompressed'))
            samples = [round(4096*math.sin(2*math.pi*220*i/48000)) for i in range(48000)]
            f.writeframes(struct.pack(f'<{len(samples)}h', *samples))
        outputs = []
        for enabled in (True, False):
            output = take_root/f'conform-{enabled}.wav'
            request = {
                'anchors': [{'takeFrame': 0, 'projectFrame': 0}, {'takeFrame': 48000, 'projectFrame': 48000}],
                'settings': [{'takeFrame': 0, 'transposeSemitones': 0}],
                'effects': [{'id': 'pitch-follow', 'enabled': enabled,
                             'params': {'manualOffsetSemitones': 7, 'preserveFormants': True}}],
                'outputRate': 44100, 'songDurationProjectFrames': 36000, 'startPositionSec': 0, 'userOffsetSec': 0,
            }
            request_file = take_root/f'conform-{enabled}.json'
            request_file.write_text(json.dumps(request))
            receipt = file_command('--conform', raw, output, request_file)
            assert receipt['sampleRate'] == 44100
            assert pcm(output, 44100) == receipt['durationFrames'] == 36000
            outputs.append(output.read_bytes())
        assert outputs[0] != outputs[1], 'pitch-follow bypass did not change conform PCM'
        bad = take_root/'invalid-conform.json'
        request['effects'][0]['params']['manualOffsetSemitones'] = '7'
        bad.write_text(json.dumps(request))
        refused = take_root/'refused-conform.wav'
        file_command('--conform', raw, refused, bad, accepted=False)
        assert not refused.exists()
        return dict(frames=36000, sampleRate=44100, bypassChangesPcm=True)
    def leases():
        h=Helper(args.helper)
        try:
            assert h.startup['testOutputOpens'] == 0 and not h.startup['voiceActive']
            h.command('mic-permission'); h.command('capture-stats'); h.command('monitor-status')
            assert h.command('status')['testOutputOpens'] == 0
            h.command('capture-begin 101 - 0'); assert h.command('status')['testOutputOpens'] == 0
            time.sleep(.15); h.command('monitor-begin 201 - 0 0')
            h.command(f'take-start 101 all "{take_root}"'); time.sleep(.15)
            s=h.command('capture-stats')
            required={'firstSampleCaptured','firstSampleHostNs','firstSampleQuality','gapPaddedFrames','gapPaddedBlocks','gapUntrustedTimestampBlocks','gapRegressions','gapOverflow','takeActive','takeCompleted','takeFrameHostNs'}
            assert required <= s.keys(), required-s.keys()
            assert s['firstSampleCaptured'] and int(s['firstSampleHostNs'])>0 and s['firstSampleQuality']=='hardware'
            assert s['takeActive'] and not s['takeCompleted'] and not s['gapOverflow']
            assert s['inputLatencySource']=='unknown' and not s['inputLatencyStable']
            (args.out/'capture-stats-active-take.json').write_text(json.dumps(s,indent=2)+'\n')
            assert (s['captureOpens'],s['armUsers'],s['monitorUsers'],s['takeUsers']) == (1,1,1,1)
            assert s['pitch']['sequence'] > 0 and 210 < s['pitch']['frequency'] < 230, s['pitch']
            for command in ('capture-end 100','take-finish 100','take-cancel 100','monitor-end 200','capture-begin 101 - 0'):
                refused=h.command(command,False); assert refused['reason']=='stale-generation'
            h.command('project-begin 1 1 0 0',False)
            receipt=h.command('take-finish 101'); assert receipt['frames'] > 0 and receipt['droppedBlocks']==0
            h.command('monitor-end 201'); h.command('capture-end 101')
            return dict(pid=h.child.pid, captureOpens=s['captureOpens'], pitchHz=s['pitch']['frequency'], frames=receipt['frames'], staleRefusals=5, armOutputOpens=0)
        finally: h.close()
    def presentation_contract():
        h=Helper(args.helper)
        try:
            prepared=load(h, 1, source)
            miss=h.command('presentation 1')
            assert not miss['found'] and miss['latestGeneration']==prepared['graphGeneration'], miss
            h.command('play-flat')
            deadline=time.monotonic()+2
            while True:
                status=h.command('status')
                hit=h.command(f'presentation {int(status["cueNowHostNs"])-2_000_000}')
                if hit['found'] and not hit['paused'] and not hit['nonAffine']: break
                assert time.monotonic()<deadline, hit
                time.sleep(.01)
            assert hit['generation']==status['transportGeneration']
            (args.out/'presentation-miss.json').write_text(json.dumps(miss))
            (args.out/'presentation-hit.json').write_text(json.dumps(hit))
            return dict(generation=hit['generation'], transportState=status['transportState'], seekCount=status['seekCount'], loopCount=status['loopCount'])
        finally: h.close()
    if not args.master_only and not args.file_contract_only: measure('leases',leases)
    if not args.master_only and not args.file_contract_only: measure('presentation',presentation_contract)
    if args.capture_contract_only:
        result['seconds']=time.monotonic()-started
        (args.out/'result.json').write_text(json.dumps(result,indent=2)+'\n')
        return
    def continuity():
        h=Helper(args.helper)
        try:
            h.command('capture-begin 301 - 0'); time.sleep(.15); h.command('monitor-begin 401 - 0 -6'); time.sleep(.2)
            before=h.command('monitor-status'); output=h.command('status')['testOutputOpens']; rows=[]
            for epoch in range(1,5):
                load(h,epoch,source); h.command('play'); time.sleep(.1)
                after=h.command('monitor-status'); status=h.command('status')
                assert after['monitorGeneration']==401 and after['captureGeneration']==301
                assert after['missingFrames']==before['missingFrames'], (before,after)
                assert status['testOutputOpens']==output, (output,status['testOutputOpens'])
                rows.append(dict(loadId=epoch,opens=status['testOutputOpens'],missing=after['missingFrames']))
                assert h.command(f'project-unload {epoch}')['unloadAnswer']==epoch
            # Both failure paths run with actual leases in the native helper.
            for command in ('project-begin 5 1 0 0','project-unload 5'):
                h.command('test-fail-project-cleanup'); r=h.command(command,False)
                assert 'cleanup is uncertain' in r['error'] and (r['captureGeneration'],r['monitorGeneration'])==(301,401)
            load(h,6,source)
            old_song=take_root/'old-song'; old_song.mkdir()
            h.command(f'take-start 301 old-song "{old_song}"'); time.sleep(.1)
            h.command('test-fail-project-cleanup'); retained=h.command('project-unload 6',False)
            assert retained['error']=='take-recording' and retained['takeActive']
            # Every unload answer has its own number, a refused one too; no other answer has one.
            assert retained['unloadAnswer']==6 and 'unloadAnswer' not in h.command('status')
            assert (retained['captureGeneration'],retained['monitorGeneration'])==(301,401)
            cancelled=h.command('project-cancel 6',False); assert cancelled['error']=='take-recording' and 'unloadAnswer' not in cancelled
            refused=h.command('project-begin 7 1 0 0',False); assert refused['error']=='take-recording'
            finished=h.command('take-finish 301'); assert Path(finished['path']).parent==old_song
            refused=h.command('project-unload 6',False)
            assert 'cleanup is uncertain' in refused['error'] and (refused['captureGeneration'],refused['monitorGeneration'])==(301,401)
            load(h,7,source); assert h.command('capture-stats')['armUsers']==1
            return dict(pid=h.child.pid, switches=rows, missingDelta=after['missingFrames']-before['missingFrames'], outputReopens=0, captureGeneration=301, monitorGeneration=401, oldSongTakeFrames=finished['frames'])
        finally: h.close()
    if not args.master_only: measure('continuity',continuity)
    def after_end():
        """Play after a song ran out, with the output kept open by the monitor."""
        h=Helper(args.helper)
        def until(want, seconds=6):
            deadline=time.monotonic()+seconds
            while not want(value:=h.command('status')):
                assert time.monotonic() < deadline, value
            return value
        def run_out():
            h.command('seek 2.9'); h.command('play-flat')
            until(lambda v: v['transportState']==2)
            # Paused at the end: the audible position is unknown for one output delay.
            until(lambda v: v['transportState']==3 and v['position']>=2.99)
        try:
            h.command('capture-begin 301 - 0'); h.command('monitor-begin 401 - 0 -12'); load(h,1,source)
            for _ in range(20):
                run_out(); h.command('play-flat')
                assert until(lambda v: v['transportState']==2 and v['position']>.01)['position']<1, 'Play did not start over'
            for _ in range(10):
                run_out(); h.command('seek 1.5'); h.command('play-flat')
                started=until(lambda v: v['transportState']==2 and .01<v['position']<2.99)['position']
                # The audible position starts one output delay before the target.
                assert 1.4<started<2.5, f'Play ignored the seek before it: {started}'
            beats=[i*.25 for i in range(12)]
            h.command('pause'); h.command(f'met-begin 0 1 .7 1 4 0 {len(beats)} 0')
            h.command(f'met-beats 0 {len(beats)} '+' '.join(map(str,beats))); h.command('met-apply')
            for target,landing in ((None,0),(1.5,1.5)):
                run_out()
                if target is not None: h.command(f'seek {target}')
                h.command('play')
                heard=until(lambda v: v['countInHeard'] is not None)['countInHeard']
                assert abs(heard['landingSeconds']-landing)<.002, heard
                started=until(lambda v: not v['countingIn'] and v['playing'] and v['position']>landing+.05)['position']
                assert started<landing+1, started
                h.command('pause')
            # Play may move the song to another output, whose seek count starts again.
            h.command('met-begin 0 0 .7 0 4 0 0 0'); h.command('met-apply')
            for output in ('alternate','original'):
                run_out(); h.command(f'test-default {output}'); h.command('seek 3'); h.command('play-flat')
                run_out(); h.command('play-flat')
                assert until(lambda v: v['transportState']==2 and v['position']>.01)['position']<1, f'Play did not start over on the {output} output'
            # A loop that ends with the song takes a seek to that end back to its start.
            for _ in range(5):
                h.command('pause'); until(lambda v: v['transportState']==3)
                h.command('loop 1 3'); h.command('seek 3'); h.command('play-flat')
                looped=until(lambda v: v['transportState']==2 and v['position']>.01)['position']
                assert .9<looped<2.5, f'Play left the loop: {looped}'
            return dict(replays=20, seekReplays=10, countIns=2, outputs=2, loops=5)
        finally: h.close()
    if not args.master_only: measure('playAfterEnd',after_end)
    def shutdown():
        h=Helper(args.helper)
        try:
            h.command('capture-begin 1 - 0'); h.command(f'take-start 1 quit "{take_root}"'); time.sleep(.12)
            at=time.monotonic(); r=h.command('quit'); h.child.wait(timeout=.75); elapsed=(time.monotonic()-at)*1000
            assert r['lastTake']['ok'] and pcm(take_root/'quit.wav')==r['lastTake']['frames']; assert elapsed<750
        finally: h.close()
        h=Helper(args.helper)
        try:
            h.command('capture-begin 1 - 0'); h.command(f'take-start 1 killed "{take_root}"'); time.sleep(.15)
            kill_now(h.child.pid)
            h.child.wait(timeout=5)
        finally: h.close()
        killed=take_root/'killed.wav'
        interrupted=killed.read_bytes()
        assert len(interrupted)>44 and struct.unpack_from('<I', interrupted, 40)[0]==0, 'kill did not leave an interrupted WAV'
        recovered=file_command('--recover-take', killed)
        assert pcm(killed)==recovered['frames'] and killed.read_bytes()[44:]==interrupted[44:]
        return dict(quitMs=elapsed, quitFrames=r['lastTake']['frames'], recoveredFrames=recovered['frames'])
    if not args.master_only: measure('shutdown',shutdown)
    if not args.master_only: measure('conform',conform)
    if args.file_contract_only:
        (args.out/'result.json').write_text(json.dumps(result,indent=2)+'\n')
        return
    def master():
        rows=[]
        for muted in (False,True):
            h=Helper(args.helper,muted=muted)
            try:
                for gain in (.25,1.,2.):
                    h.command(f'master {gain}'); load(h,int(gain*4),source); h.command('play'); time.sleep(.15)
                    r=h.command('status'); expected=0 if muted else 4095/32768*gain
                    error=max(abs(x-expected) for x in r['testOutputSamples'][-2048:]); assert error<=1e-6,(gain,error)
                    assert r['serviceOwnsMasterGain']
                    rows.append(dict(muted=muted,gain=gain,maxSongError=error)); h.command(f'project-unload {int(gain*4)}')
                h.command('master 1'); load(h,9,source); h.command('lane 0 0 0 0'); h.command('play'); h.command('test-voice-constant')
                h.command('capture-begin 1 - 0'); time.sleep(.15); h.command('monitor-begin 1 - 0 0'); time.sleep(.2)
                h.command('master 1'); time.sleep(.15); unity=h.command('status')['testOutputSamples']
                h.command('master .25'); time.sleep(.15); quarter=h.command('status')['testOutputSamples']
                a=math.sqrt(sum(x*x for x in unity)/len(unity)); b=math.sqrt(sum(x*x for x in quarter)/len(quarter))
                if muted: assert max(map(abs,unity+quarter))==0
                else:
                    assert max(abs(x-.125) for x in unity) <= 1e-6
                    assert max(abs(x-.03125) for x in quarter) <= 1e-6, 'WP2 singleton: monitor must follow quarter master gain'
                    assert .249 < b/a < .251,(a,b)
                rows.append(dict(muted=muted,voiceUnityRms=a,voiceQuarterRms=b,ratio=b/a if a else None))
            finally: h.close()
        return dict(rows=rows)
    measure('master',master)
    def output_lifetime():
        rows=[]
        for armed in (False,True):
            saved='missing-saved-voice-output' if armed else None
            h=Helper(args.helper,output=saved)
            try:
                default=h.startup['deviceInventory']['defaultOutputUid']
                assert h.startup['outputUid']==default and h.startup['outputFallback']==armed
                assert h.startup['selectedOutput']==(saved or '')
                if armed: h.command('capture-begin 1 - 0')
                h.command('monitor-begin 1 - 0 -6'); time.sleep(.12)
                assert h.command('status')['serviceOutputUid']==default
                refused=h.command('park',False)
                assert refused['errorCode']=='voice-active' and refused['error']!='voice-active'
                ended=h.command('monitor-end 1'); assert ended['physicalOutputReleased']
                before=h.command('status'); time.sleep(.08); after=h.command('status')
                assert after['physicalOutputReleased'] and before['testRenderedFrames']==after['testRenderedFrames']
                h.command('park'); assert h.command('status')['physicalOutputReleased']
                h.command('monitor-begin 2 - 0 -6'); time.sleep(.12)
                lost=h.command('test-monitor-loss'); assert lost['physicalOutputReleased']
                assert not h.command('monitor-status')['running']
                if armed: assert h.command('capture-stats')['armUsers']==1
                rows.append(dict(armed=armed,renderedAfterStop=after['testRenderedFrames'],released=True))
            finally: h.close()
        h=Helper(args.helper)
        try:
            h.command('capture-begin 1 - 1')
            refused=h.command('monitor-begin 1 - 0 -6',False)
            assert refused['reason']=='error' and refused['captureArmed'], refused
            assert refused['physicalOutputReleased'], 'Failed monitor-begin left output running'
            settled=h.command('status')
            assert settled['testOutputOpens']==1 and settled['physicalOutputReleased'], settled
        finally: h.close()
        return dict(rows=rows)
    def cue_confirmation():
        h=Helper(args.helper)
        try:
            h.command('cue 1 0 1 1 0 0 1 60')
            deadline=time.monotonic()+5
            while True:
                ended=h.command('status')
                if not ended['cueActive']: break
                assert time.monotonic()<deadline, 'cue phrase did not end'
                time.sleep(.025)
            assert ended['baseHostState']==2, (ended['baseHostState'],ended['cueActive'])
            confirmed=h.command('cue-confirm 1 1')
            assert confirmed['baseHostState']==2 and confirmed['cueActive'], (confirmed['baseHostState'],confirmed['cueActive'])
            return dict(baseHostState=confirmed['baseHostState'],cueActive=confirmed['cueActive'])
        finally: h.close()
    def output_rollback():
        h=Helper(args.helper)
        try:
            h.command('output '+h.startup['outputUid'].encode().hex())
            load(h,1,source); h.command('play'); h.command('capture-begin 1 - 0'); time.sleep(.15)
            h.command('monitor-begin 1 - 0 -6'); time.sleep(.12)
            before=h.command('status'); h.command('test-default alternate'); h.command('test-fail-output-swap')
            failed=h.command('output '+b'singz:fake-new-default'.hex(),False)
            assert 'Injected output swap failure' in failed['error'],failed
            after=h.command('status'); monitor=h.command('monitor-status')
            assert after['outputUid']==before['outputUid'] and after['selectedOutput']==before['selectedOutput']
            assert after['serviceOutputUid']==before['serviceOutputUid']==after['outputUid']
            assert monitor['running'] and (after['captureGeneration'],after['monitorGeneration'])==(1,1)
            return dict(pid=h.child.pid,outputUid=after['outputUid'],selectedOutput=after['selectedOutput'],monitorRunning=True)
        finally: h.close()
    def saved_output_during_take():
        saved = 'singz:fake-new-default'
        h = Helper(args.helper, output=saved)
        try:
            original = h.startup['deviceInventory']['defaultOutputUid']
            load(h, 1, source)
            h.command('play')
            h.command('capture-begin 31 - 0')
            folder = take_root / 'saved-output'
            folder.mkdir()
            h.command(f'take-start 31 saved-output "{folder}"')
            deadline = time.monotonic() + 5
            while h.command('capture-stats')['takeFrame'] == 0:
                assert time.monotonic() < deadline, 'Take received no fixture frames'
                time.sleep(.01)
            before = h.command('status')
            h.command('test-default alternate')
            deferred = h.command('route-reconcile')
            assert deferred['takeActive'] and deferred['playing'] and deferred['outputFallback']
            assert deferred['outputUid'] == original and deferred['selectedOutput'] == saved
            during = h.command('status')
            assert during['graphGeneration'] == before['graphGeneration']
            assert during['testOutputOpens'] == before['testOutputOpens']
            finished = h.command('take-finish 31')
            assert pcm(Path(finished['path'])) == finished['frames']
            restored = h.command('route-reconcile')
            assert restored['outputUid'] == restored['selectedOutput'] == saved and not restored['outputFallback']
            assert restored['captureGeneration'] == before['captureGeneration']
            return dict(savedOutput=saved, deferredDuringTake=True)
        finally:
            h.close()
    def quit_failure():
        h=Helper(args.helper)
        folder=take_root/'quit-error'; folder.mkdir(); target=folder/'SingZ-microphone-close-failure.wav'
        try:
            h.command('capture-begin 1 - 0'); h.command(f'record 1 41 "{target}"'); time.sleep(.08)
            target.write_bytes(b'preserve-existing')
            receipt=h.command('quit',False); assert h.child.wait(timeout=.75)!=0
            assert target.read_bytes()==b'preserve-existing'
            assert (folder/'.writing-41'/target.name).is_file()
            return dict(exitCode=h.child.returncode,existingPreserved=True,recoverableStaging=True)
        finally: h.close()
    def saved_output_during_monitor():
        saved = 'singz:fake-new-default'
        h = Helper(args.helper, output=saved)
        try:
            original = h.startup['outputUid']
            load(h, 1, source)
            h.command('play-flat')
            h.command('capture-begin 31 - 0')
            h.command('monitor-begin 41 - 0 -6')
            before = h.command('status')
            h.command('test-default alternate')
            deferred = h.command('route-reconcile')
            assert deferred['outputUid'] == deferred['serviceOutputUid'] == original, deferred
            assert deferred['outputFallback'] and deferred['playing'], deferred
            assert deferred['graphGeneration'] == before['graphGeneration'], deferred
            assert h.command('status')['testOutputOpens'] == before['testOutputOpens'], deferred
            monitor = h.command('monitor-status')
            assert monitor['running'] and monitor['monitorGeneration'] == before['monitorGeneration'] == 41, monitor
            h.command('monitor-end 41')
            h.command('route-reconcile')
            deadline = time.monotonic() + 5
            while True:
                restored = h.command('status')
                if restored['playing']:
                    break
                assert time.monotonic() < deadline, restored
                time.sleep(.01)
            assert restored['outputUid'] == restored['serviceOutputUid'] == saved, restored
            assert restored['selectedOutput'] == saved and not restored['outputFallback'], restored
            assert restored['playing'] and not restored['monitorActive'] and restored['captureGeneration'] == 31, restored
            return dict(savedOutput=saved, deferredDuringMonitor=True)
        finally: h.close()
    def system_default_during_monitor():
        # System default follows the system on a command the user gives, also
        # while a monitor is live. Only returns to a saved device wait.
        h = Helper(args.helper)
        try:
            original = h.startup['outputUid']
            load(h, 1, source)
            h.command('capture-begin 31 - 0')
            h.command('monitor-begin 41 - 0 -6')
            h.command('test-default alternate')
            held = h.command('route-reconcile')
            assert held['outputUid'] == original and h.command('monitor-status')['running'], held
            h.command('play-flat')
            played = h.command('status')
            assert played['selectedOutput'] == '' and played['outputUid'] == 'singz:fake-new-default', played
            return dict(followedOnPlay=True)
        finally: h.close()
    if not args.master_only:
        measure('cueConfirmation',cue_confirmation)
        measure('outputLifetime',output_lifetime)
        measure('outputRollback',output_rollback)
        measure('savedOutputDuringTake',saved_output_during_take)
        measure('savedOutputDuringMonitor',saved_output_during_monitor)
        measure('systemDefaultDuringMonitor',system_default_during_monitor)
        measure('quitFailure',quit_failure)
    if args.baseline_helper:
        def unused():
            rows=[]
            for path in (args.baseline_helper,args.helper):
                h=Helper(path,legacy=path==args.baseline_helper)
                try:
                    before=stats(h.child.pid); time.sleep(10); idle=stats(h.child.pid)
                    load(h,1,source); after=stats(h.child.pid)
                    rows.append(dict(helper=str(path),before=before,idle=idle,afterProject=after))
                finally: h.close()
            delta=rows[1]['idle']['rssKiB']-rows[0]['idle']['rssKiB']; project=rows[1]['afterProject']['rssKiB']-rows[0]['afterProject']['rssKiB']
            assert delta<=2048 and project<=2048,(delta,project)
            return dict(rows=rows,idleDeltaKiB=delta,projectDeltaKiB=project)
        measure('unusedRss',unused)
    result['seconds']=time.monotonic()-started
    (args.out/'result.json').write_text(json.dumps(result,indent=2)+'\n')

if __name__=='__main__': main()
