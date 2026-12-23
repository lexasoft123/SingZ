#!/usr/bin/env python3
"""A refused native project prepare must preserve an independently playing cue."""
import json
from pathlib import Path
import signal
import sys
import tempfile
import time
from test_native_project_lifecycle import Helper, begin, tone

# Nine 10 s reply windows plus timed cue holds, quit, cleanup, and margin.
OVERALL_DEADLINE_SECONDS = 120


def deadline_expired(_signal, _frame):
    raise TimeoutError(f'cue failure driver exceeded {OVERALL_DEADLINE_SECONDS} s overall deadline')


signal.signal(signal.SIGALRM, deadline_expired)
signal.alarm(OVERALL_DEADLINE_SECONDS)
helper = Helper(Path(sys.argv[1]).resolve(), fail_project_prepare=True)
out = Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
try:
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / 'song.wav'; tone(path, 440)
        helper.command('cue-timed 1 3 1 3 0 0 0 0 .01 .01 .5 1 0 0 1 60')
        time.sleep(.15)
        before = helper.command('test-status')
        begin(helper, 1, 'song', path)
        refused = helper.command('project-apply', accepted=False)
        assert 'native cleanup is uncertain' not in refused['error'], refused
        during = helper.command('test-status')
        time.sleep(.15)
        after = helper.command('test-status')
        assert before['cueActive'] and after['cueActive']
        assert after['testOutputOpens'] == before['testOutputOpens']
        assert after['testRenderedFrames'] > during['testRenderedFrames'], 'cue output stopped after refused prepare'
        assert after['testSilentBlocks'] == before['testSilentBlocks'], 'cue gap after refused prepare'
        assert max(abs(value) for value in after['testOutputSamples']) > .01
        helper.command('cue-cancel 1')
        result = dict(pid=helper.child.pid, before=before['testOutputOpens'],
                      after=after['testOutputOpens'], quitMs=helper.quit(), refusal=refused['error'])
        (out / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
        print(json.dumps(result))
finally:
    helper.close()
    signal.alarm(0)
