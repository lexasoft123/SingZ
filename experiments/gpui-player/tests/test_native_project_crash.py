#!/usr/bin/env python3
"""External SIGKILL: one replacement, automatic paused recovery, no orphan.

Usage: test_native_project_crash.py UI_TEST_RELEASE_APP OUTPUT
Hidden, muted, generated media and isolated profile only.
"""
import argparse
import json
import math
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import tempfile
import time
import wave


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app',type=Path)
    parser.add_argument('out',type=Path)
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
        wrapper=root/'helper'
        wrapper.write_text(f'#!{sys.executable}\nimport os,sys,json\nif "--output" in sys.argv:\n with open({str(launches)!r},"a") as log:log.write(json.dumps({{"pid":os.getpid()}})+"\\n")\nos.execv({str(helper)!r},[{str(helper)!r},*sys.argv[1:]])\n')
        wrapper.chmod(0o700)
        environment={key:value for key,value in os.environ.items() if not key.startswith('SINGZ_')}
        environment.update(SINGZ_MUTE='1',SINGZ_NO_SYNC='1',SINGZ_GPUI_BACKGROUND='1',
            SINGZ_GPUI_TEST_NO_CAPTURE='1',SINGZ_GPUI_CONFIG_DIR=str(root/'config'),
            SINGZ_GPUI_PROJECTS_ROOT=str(root/'library'),SINGZ_GPUI_TEST_PROJECT=str(project),
            SINGZ_GPUI_PERF_SCENARIO=str(scenario),SINGZ_GPUI_AUDIO_HELPER=str(wrapper))
        child=None
        try:
            with (out/'app.log').open('w') as log:
                child=subprocess.Popen([str(app)],env=environment,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
                deadline=time.monotonic()+60
                while not (scenario/'ready.json').is_file():
                    assert child.poll() is None, (out/'app.log').read_text()
                    assert time.monotonic()<deadline, 'crash ready deadline'
                    time.sleep(.005)
                before=json.loads((scenario/'ready.json').read_text())
                assert before['playing'] and alive(before['pid'])
                os.kill(before['pid'],signal.SIGKILL)
                (scenario/'killed').touch()
                child.wait(timeout=max(.001,deadline-time.monotonic()))
                assert child.returncode==0 and (scenario/'result.json').is_file(), (scenario/'failure.txt').read_text() if (scenario/'failure.txt').exists() else (out/'app.log').read_text()
                result=json.loads((scenario/'result.json').read_text())
                pids=[json.loads(line)['pid'] for line in launches.read_text().splitlines()]
                assert pids==[result['oldPid'],result['newPid']], f'expected exactly one replacement: {pids}'
                assert all(not alive(pid) for pid in pids), f'orphan helper: {pids}'
                result.update(orphanHelpers=0,helperLaunches=2,seconds=time.monotonic()-started)
                (out/'result.json').write_text(json.dumps(result,indent=2)+'\n')
                print(json.dumps(result,indent=2))
        finally:
            if child is not None and child.poll() is None:
                os.killpg(child.pid,signal.SIGKILL)
                child.wait(timeout=5)


if __name__=='__main__':
    main()
