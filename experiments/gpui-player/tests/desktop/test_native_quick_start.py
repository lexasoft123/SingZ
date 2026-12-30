"""Hidden native contextual tour, real controls/keyboard/geometry and restart."""
import argparse,hashlib,json,os,platform,shutil,signal,subprocess,sys,tempfile,threading,time,importlib.util
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "recording"))
from test_native_voice_takes_ui import FIRST_CLICK, make_project, peak_frame

p=argparse.ArgumentParser();p.add_argument('app',type=Path);p.add_argument('out',type=Path)
record_mode = p.add_mutually_exclusive_group()
record_mode.add_argument('--record-locales', action='store_true', help='Check the Record balloon in all 15 locales')
record_mode.add_argument('--record', action='store_true', help='Drive Record with and without a fake input device')
args=p.parse_args();app=args.app.resolve(strict=True);out=args.out.resolve();out.mkdir(parents=True,exist_ok=True)
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()


def fixture(library, *, extra_tracks=0):
    project = make_project(library, 'Quick start fixture')
    assert list(library.iterdir()) == [project]
    document = project / 'project.json'
    data = json.loads(document.read_text())
    assert data['version'] == 2
    vocals = project / 'stems/vocals.wav'
    assert peak_frame(vocals) == FIRST_CLICK
    if extra_tracks:
        custom = []
        for index in range(extra_tracks):
            track = f'custom-guide-{index}'
            file = f'stems/{track}.wav'
            shutil.copyfile(vocals, project / file)
            custom.append({'id': track, 'label': f'Guide {index}', 'file': file, 'color': '#ff9ad5'})
        data['settings']['custom'] = custom
        document.write_text(json.dumps(data))
        assert {file.relative_to(project).as_posix() for file in (project / 'stems').iterdir()} == {
            'stems/vocals.wav', *(track['file'] for track in custom)}
    return project


def record_tour(root, locales):
    # Put Voice below the scroll viewport at the minimum window size.
    project = fixture(root / 'library', extra_tracks=8)
    helper = app.with_name('singz-gpui-audio').resolve(strict=True)
    wrapper = root / 'fake-audio'
    wrapper.write_text(f'''#!{sys.executable}
import json, os, subprocess, sys
helper = {str(helper)!r}
args = sys.argv[1:]
if not args or args[0] in ('--output', '--provider', '--devices'):
    args = ['--test-fake-host', *args]
if '--devices' in args and os.environ['SINGZ_WP9_INPUT'] == 'absent':
    inventory = json.loads(subprocess.check_output([helper, *args], timeout=5))
    inventory['defaultInputUid'] = ''
    for device in inventory['devices']:
        device['inputChannels'] = 0
    print(json.dumps(inventory))
else:
    os.execv(helper, [helper, *args])
''')
    wrapper.chmod(0o700)
    for name in ('home', 'tmp', 'prefs'):
        (root / name).mkdir()
    environment = {key: value for key, value in os.environ.items() if not key.startswith('SINGZ_')}
    environment.update(HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'), SINGZ_LANG='en',
        SINGZ_MUTE='1', SINGZ_NO_SYNC='1', SINGZ_NO_SYSTEM_ENGINES='1',
        SINGZ_GPUI_BACKGROUND='1', SINGZ_GPUI_TEST_NO_CAPTURE='1',
        SINGZ_GPUI_AUDIO_HELPER=str(wrapper), SINGZ_GPUI_CONFIG_DIR=str(root / 'prefs'),
        SINGZ_GPUI_PROJECTS_ROOT=str(project.parent), SINGZ_GPUI_TEST_PROJECT=str(project),
        SINGZ_PACK_DIR=str(root / 'no-pack'), SINGZ_MODELS_DIR=str(root / 'no-models'))
    for stage in (('locales',) if locales else ('present', 'absent')):
        folder = out / stage
        folder.mkdir()
        child_env = {**environment, 'SINGZ_WP9_INPUT': stage, 'SINGZ_GPUI_GUIDE_TEST': str(folder),
                     'SINGZ_GPUI_GUIDE_RECORD': stage}
        inventory = json.loads(subprocess.check_output([str(wrapper), '--devices'], env=child_env, timeout=5))
        assert inventory['ok'] and inventory['fixture']
        assert any(device['inputChannels'] > 0 for device in inventory['devices']) == (stage != 'absent')
        with (folder / 'guide.log').open('w') as log:
            child = subprocess.Popen([str(app)], env=child_env,
                stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                child.wait(timeout=110)
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
        result_file = folder / 'result.json'
        assert child.returncode == 0 and result_file.is_file(), (folder / 'guide.log').read_text()
        result = json.loads(result_file.read_text())
        assert result['record'] == (stage != 'absent') and result['passedTraining'], result
        if stage == 'absent':
            assert result['cases'] == [], result
            continue
        cases = result['cases']
        locales_seen = {case['locale'] for case in cases}
        if stage == 'locales':
            dictionaries = Path(__file__).resolve().parents[4] / 'src/shared/i18n'
            assert locales_seen == {path.parent.name for path in dictionaries.glob('*/native.ts')}
            assert len(locales_seen) == 15
        else:
            assert locales_seen == {'en'}
        assert len(cases) == len(locales_seen) * 2
        assert {(case['locale'], tuple(case['viewport'])) for case in cases} == {
            (locale, viewport) for locale in locales_seen for viewport in ((940, 600), (1280, 800))}
        for case in cases:
            state = json.loads((folder / f'{case["capture"]}.state.json').read_text())
            assert state['hidden'] and not state['active'] and state['target'] and case['fits'], case
            guide = state['guide']
            assert guide['copyLocale'] == case['locale']
            assert guide['targets'][guide['index'] - 1:guide['index'] + 2] == ['tempo', 'record', 'training']
            assert case['recordLabel'] in guide['body'] and case['voiceLabel'] in guide['body']
            assert '{' not in guide['body'] and guide['title'] != 'quickStart.step.record.title'


if args.record or args.record_locales:
    with tempfile.TemporaryDirectory(prefix='singz-native-record-guide-') as temp:
        record_tour(Path(temp).resolve(), args.record_locales)
    print('PASS: Record tour in all 15 locales at both sizes' if args.record_locales else
          'PASS: Record tour between Tempo and Training, skipped when input inventory is empty')
    raise SystemExit(0)

spec=importlib.util.spec_from_file_location('interface_perf',Path(__file__).resolve().parents[1] / 'support/interface-perf.py');perf=importlib.util.module_from_spec(spec);spec.loader.exec_module(perf)
with tempfile.TemporaryDirectory(prefix='singz-native-guide-') as temp:
 root=Path(temp).resolve();fixture(root/'library');(root/'home').mkdir();env={k:v for k,v in os.environ.items() if not k.startswith('SINGZ_')};env.update(HOME=str(root/'home'),SINGZ_MUTE='1',SINGZ_NO_SYNC='1',SINGZ_NO_SYSTEM_ENGINES='1',SINGZ_LANG='en',SINGZ_GPUI_BACKGROUND='1',SINGZ_GPUI_DEMO='1',SINGZ_GPUI_TEST_NO_CAPTURE='1',SINGZ_GPUI_CONFIG_DIR=str(root/'prefs'),SINGZ_GPUI_PROJECTS_ROOT=str(root/'library'))
 for name in ['main','restart']:
  folder=out/name;folder.mkdir(exist_ok=True);(folder/'result.json').unlink(missing_ok=True);child_env=env.copy();child_env['SINGZ_GPUI_GUIDE_TEST']=str(folder)
  if name=='restart':child_env['SINGZ_GPUI_GUIDE_RESTART']='1'
  resources=[];stop=threading.Event();started=time.monotonic()
  with (folder/'guide.log').open('w') as log:
   child=subprocess.Popen([str(app)],env=child_env,stdout=log,stderr=subprocess.STDOUT)
   def sample():
    previous=None
    while not stop.wait(.5):
     try:
      if platform.system()!='Darwin':resources.append({'available':False,'reason':'macOS resource counters unavailable'});return
      cpu,memory=perf.process_usage(child.pid);now=time.monotonic()
      if previous:resources.append({'elapsedSeconds':now-started,'processCpuPercent':(cpu-previous[0])/((now-previous[1])*1e9)*100,'processFootprintBytes':memory,'gpuSystem':perf.gpu_usage()})
      previous=(cpu,now)
     except OSError:return
   thread=threading.Thread(target=sample,daemon=True);thread.start()
   try:child.wait(timeout=130)
   finally:
    if child.poll() is None:child.kill();child.wait(timeout=5)
    stop.set();thread.join(timeout=4)
  (folder/'performance.json').write_text(json.dumps({'scope':'GPUI process CPU/footprint, system-wide GPU; demo controls without audio/input workers','wallSeconds':time.monotonic()-started,'samples':resources,'liveFps':{'available':False,'reason':'hidden static renders do not measure live display cadence'}},indent=2))
  assert child.returncode==0 and (folder/'result.json').is_file(),(folder/'guide.log').read_text()
  result=json.loads((folder/'result.json').read_text())
  if name=='main':
   assert all(result[k] for k in ['welcome','keyboardTrap','back','modalInputBlocked','cutoutTargetPixelExact','helpEntry','settingsEntry','escape','hidden','muted']);assert result['sizes']==2 and result['librarySteps']==4 and result['playerSteps']==7
   images=list(folder.glob('*.png'));assert len(images)==30,len(images)
   states=[json.loads(p.read_text()) for p in folder.glob('*.state.json')];assert len(states)==28 and sorted({tuple(s['viewport']) for s in states})==[(1060.,640.),(1280.,800.)]
  else:assert result=={'restart':True,'manualReplay':True}
  assert json.loads((root/'prefs/quick-start.json').read_text())=={'version':1,'seen':True}
 (out/'fixture.json').write_text(json.dumps({'appSha256':sha(app),'sourceCopySha256':sha(Path(__file__).parents[2]/'src/desktop/quick_start_copy.json'),'hidden':True,'muted':True,'noNode':True,'demo':True,'microphoneCaptureDisabled':True,'viewportSizes':[[1280,800],[1060,640]],'scale':2,'locale':'en','reference':'production captures absent; new states are candidates'},indent=2))
print('PASS: anchored welcome/library/player tours, two sizes, keyboard trap, modal input guard, Back/Next/Done/Escape, help/settings entry, restart and manual replay')
