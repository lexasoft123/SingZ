"""Drive the hidden macOS shell regressions on a --features ui-tests build."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from test_native_accessibility_routes import kill_group


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('out', type=Path)
    args = parser.parse_args()
    if sys.platform != 'darwin':
        raise SystemExit('Requires macOS AccessKit readback')
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='singz-shell-parity-') as directory:
        root = Path(directory).resolve()
        for folder in ('prefs', 'projects', 'tmp', 'cache', 'home'):
            (root / folder).mkdir()
        library = root / 'projects'
        fixture = {'version': 2, 'settings': {'nativeEmptyTracks': True, 'custom': []}}
        projects = {library / f'Shell fixture {number}' for number in range(7)}
        for project in projects:
            project.mkdir()
            (project / 'project.json').write_text(json.dumps(fixture), encoding='utf-8')
        assert set(library.iterdir()) == projects
        assert all(json.loads((project / 'project.json').read_text(encoding='utf-8')) == fixture
                   for project in projects)
        env = {key: value for key, value in os.environ.items() if not key.startswith('SINGZ_')}
        env.update(
            HOME=str(root / 'home'),
            SINGZ_GPUI_BACKGROUND='1', SINGZ_MUTE='1', SINGZ_NO_SYNC='1',
            SINGZ_NO_SYSTEM_ENGINES='1', SINGZ_GPUI_TEST_NO_CAPTURE='1',
            SINGZ_GPUI_CONFIG_DIR=str(root / 'prefs'), SINGZ_GPUI_PROJECTS_ROOT=str(library),
            SINGZ_GPUI_SHELL_PARITY_TEST=str(out), SINGZ_PACK_DIR=str(root / 'pack'),
            SINGZ_MODELS_DIR=str(root / 'models'), TMPDIR=str(root / 'tmp'),
            XDG_CACHE_HOME=str(root / 'cache'),
        )
        log_path = out / 'shell-parity.log'
        with log_path.open('w') as log:
            child = subprocess.Popen([str(args.app.resolve(strict=True))], env=env,
                                     stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                status = child.wait(timeout=45)
            finally:
                if child.poll() is None:
                    kill_group(child)
        output = log_path.read_text()
        print(output, end='')
        if status != 0 or any(f'PASS {case}' not in output for case in (
            'LIBRARY-03 Shift+Tab', 'Downloads dismisses popovers and freezes backdrop',
        )):
            raise SystemExit(status or 1)


if __name__ == '__main__':
    main()
