#!/usr/bin/env python3
"""External helper termination: automatic paused recovery and no orphan.

Usage: test_native_project_crash.py UI_TEST_RELEASE_APP OUTPUT [--repeat-crashes]
The repeat mode exhausts three automatic retries, then clicks Settings Retry.
Hidden, muted, generated media and isolated profile only.
"""
import argparse
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "support"))
from native_test_process import kill_now, kill_tree, process_alive as alive


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--repeat-crashes',action='store_true')
    args=parser.parse_args()
    app=args.app.resolve()
    out=args.out.resolve()
    out.mkdir(parents=True,exist_ok=True)
    helper=app.with_name('singz-gpui-audio')
    launches=out/'helpers.jsonl'
    launches.write_text('')
    started=time.monotonic()
    with tempfile.TemporaryDirectory(prefix='singz-project-crash-') as temporary:
        root=Path(temporary)
        project=root/'library'/'Crash'
        (project/'stems').mkdir(parents=True)
        with wave.open(str(project/'stems'/'vocals.wav'),'wb') as audio:
            audio.setparams((1,2,48000,0,'NONE',''))
            audio.writeframes(b''.join(struct.pack('<h',round(1000*math.sin(i*math.tau*220/48000))) for i in range(48000))*12)
        (project/'project.json').write_text(json.dumps({'version':2,'name':'Crash','settings':{}}))
        scenario=root/'scenario'
        scenario.mkdir()
        (scenario/'wp1-auto-crash').touch()
        if args.repeat_crashes:
            (scenario/'repeat-crashes').touch()
        wrapper=root/'helper'
        wrapper.write_text(f'#!{sys.executable}\nimport os,sys,json\nif "--output" in sys.argv:\n with open({str(launches)!r},"a") as log:log.write(json.dumps({{"pid":os.getpid()}})+"\\n")\nos.execv({str(helper)!r},[{str(helper)!r},*sys.argv[1:]])\n')
        wrapper.chmod(0o700)
        environment={key:value for key,value in os.environ.items() if not key.startswith('SINGZ_')}
        environment.update(SINGZ_LANG='en',SINGZ_MUTE='1',SINGZ_NO_SYNC='1',SINGZ_GPUI_BACKGROUND='1',
            SINGZ_GPUI_TEST_NO_CAPTURE='1',SINGZ_GPUI_CONFIG_DIR=str(root/'config'),
            SINGZ_GPUI_PROJECTS_ROOT=str(root/'library'),SINGZ_GPUI_TEST_PROJECT=str(project),
            SINGZ_GPUI_PERF_SCENARIO=str(scenario),SINGZ_GPUI_AUDIO_HELPER=str(wrapper))
        child=None
        try:
            with (out/'app.log').open('w') as log:
                child=subprocess.Popen([str(app)],env=environment,stdout=log,stderr=subprocess.STDOUT,start_new_session=os.name!='nt')
                deadline=time.monotonic()+60
                def wait_receipt(name, max_launches=None):
                    receipt=scenario/name
                    while True:
                        try:
                            return json.loads(receipt.read_text())
                        except (FileNotFoundError,json.JSONDecodeError):
                            pass  # The app can create the receipt before the write completes.
                        assert child.poll() is None, (scenario/'failure.txt').read_text() if (scenario/'failure.txt').exists() else (out/'app.log').read_text()
                        assert time.monotonic()<deadline, f'crash receipt deadline: {name}'
                        if max_launches is not None:
                            assert len(launches.read_text().splitlines())<=max_launches, 'fourth automatic recovery launched a fifth helper'
                        time.sleep(.005)
                first_marker='killed-1' if args.repeat_crashes else 'killed'
                before=wait_receipt('ready.json')
                assert before['playing'] and alive(before['pid'])
                kill_now(before['pid'])
                (scenario/first_marker).touch()
                if args.repeat_crashes:
                    for attempt in range(1,4):
                        current=wait_receipt(f'recovered-{attempt}.json',attempt+1)
                        assert current['paused'] and alive(current['pid'])
                        kill_now(current['pid'])
                        (scenario/f'killed-{attempt+1}').touch()
                    exhausted=wait_receipt('exhausted.json',4)
                    pids=[json.loads(line)['pid'] for line in launches.read_text().splitlines()]
                    assert len(pids)==4 and pids==exhausted['automaticPids'], pids
                    assert len(set(pids))==4 and all(not alive(pid) for pid in pids), pids
                    assert exhausted['automaticRecoveries']==3 and exhausted['observationMs']>=1000
                    assert exhausted['failureState']['tracksAudioFailed'] and not exhausted['failureState']['playing']
                    assert exhausted['failureState']['notice']==exhausted['failureState']['routeError']
                    # The notice is user copy, never a raw OS error (a kill during a write is a broken pipe).
                    assert 'stopped responding' in exhausted['failureState']['notice'] and 'os error' not in exhausted['failureState']['notice'], exhausted['failureState']
                    (scenario/'retry').touch()
                child.wait(timeout=max(.001,deadline-time.monotonic()))
                assert child.returncode==0 and (scenario/'result.json').is_file(), (scenario/'failure.txt').read_text() if (scenario/'failure.txt').exists() else (out/'app.log').read_text()
                result=json.loads((scenario/'result.json').read_text())
                pids=[json.loads(line)['pid'] for line in launches.read_text().splitlines()]
                if args.repeat_crashes:
                    assert pids==[*result['automaticPids'],result['manualRetryPid']] and len(pids)==5, pids
                    assert result['automaticRecoveries']==3 and result['settingsRetryClicked'] and result['paused']
                    assert abs(result['afterPosition']-result['beforePosition'])<=.03, result
                else:
                    assert pids==[result['oldPid'],result['newPid']], f'expected exactly one replacement: {pids}'
                assert all(not alive(pid) for pid in pids), f'orphan helper: {pids}'
                result.update(orphanHelpers=0,helperLaunches=len(pids),seconds=time.monotonic()-started)
                (out/'result.json').write_text(json.dumps(result,indent=2)+'\n')
                print(json.dumps(result,indent=2))
        finally:
            if child is not None and child.poll() is None:
                kill_tree(child.pid)
                child.wait(timeout=5)
            for path in scenario.iterdir():
                if path.suffix in ('.json','.png','.txt'):
                    shutil.copy2(path,out/('scenario-'+path.name))


if __name__=='__main__':
    main()
