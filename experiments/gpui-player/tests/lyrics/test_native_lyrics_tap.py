#!/usr/bin/env python3
"""Hidden, muted click and drag on saved lyrics, with word paint sampled while paused.

A click seeks even when the pointer moves a little between press and release; a drag never does.
The audio helper runs on its fake host, so no device is opened.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

LINES = ["Take a breath and find your sound", "Come and sing along with me", "Every voice can learn to fly"]


def sibling(filename):
    spec = importlib.util.spec_from_file_location(filename[:-3], Path(__file__).resolve().parents[1] / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def lyrics():
    rows = []
    for index, text in enumerate(LINES):
        words, start = text.split(), 1. + index * 3
        step = 2.4 / len(words)
        rows.append({"text": text, "start": start, "end": start + 2.4, "words": [
            {"w": word, "s": start + at * step, "e": start + (at + 1) * step} for at, word in enumerate(words)]})
    return {"source": "edited", "lines": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("helper", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    app, helper = args.app.resolve(strict=True), args.helper.resolve(strict=True)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    assert not any(out.iterdir()), "Use a fresh evidence directory"
    sys.dont_write_bytecode = True
    with tempfile.TemporaryDirectory(prefix="singz-lyrics-tap-") as directory:
        root = Path(directory).resolve()
        library = root / "library"
        project = sibling("recording/test_native_voice_takes_ui.py").make_project(library, "Lyrics tap fixture")
        (project / "lyrics.json").write_text(json.dumps(lyrics()))
        document = json.loads((project / "project.json").read_text())
        settings = document["settings"]
        # The driver checks these saved values: A2 to C3, C major, 96 bpm.
        # Saved pitch is cents above 55 Hz per 10 ms frame, and xN is N silent frames.
        settings["melody"]["f0"] = " ".join(["x100"] + ["1200"] * 240 + ["x60"] + ["1500"] * 240 + ["x560"])
        settings["key"] = {"pc": 0, "minor": False, "detVersion": 2}
        settings["beat"].update(bpm=96, beats=[beat * .625 for beat in range(19)],
                                downbeats=list(range(0, 19, 4)), autoDownbeats=list(range(0, 19, 4)))
        (project / "project.json").write_text(json.dumps(document))
        assert [path.name for path in library.iterdir()] == [project.name]
        fake = root / "fake-audio"
        fake.write_text(f"""#!{sys.executable}
import os, sys
args = sys.argv[1:]
if not args or args[0] in ('--output', '--provider'):
    args = ['--test-fake-host', *args]
os.execv({str(helper)!r}, [{str(helper)!r}, *args])
""")
        fake.chmod(0o700)
        for name in ("home", "tmp", "prefs"):
            (root / name).mkdir()
        env = {key: value for key, value in os.environ.items() if not key.startswith("SINGZ_")}
        env.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp"), SINGZ_MUTE="1", SINGZ_NO_SYNC="1",
                   SINGZ_NO_SYSTEM_ENGINES="1", SINGZ_LANG="en", SINGZ_GPUI_BACKGROUND="1",
                   SINGZ_GPUI_TEST_NO_CAPTURE="1", SINGZ_GPUI_AUDIO_HELPER=str(fake),
                   SINGZ_GPUI_CONFIG_DIR=str(root / "prefs"), SINGZ_GPUI_PROJECTS_ROOT=str(library),
                   SINGZ_PACK_DIR=str(root / "missing-pack"), SINGZ_MODELS_DIR=str(root / "missing-models"),
                   SINGZ_GPUI_TEST_PROJECT=str(project), SINGZ_GPUI_NATIVE_LYRICS=str(out / "frames"))
        with (out / "app.log").open("w") as log:
            child = subprocess.Popen([str(app)], env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                child.wait(timeout=100)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=5)
                raise
        text = (out / "app.log").read_text()
        assert child.returncode == 0 and "NATIVE_LYRICS passed" in text, text[-5000:]
        frames = json.loads((out / "frames/frames.json").read_text())
        assert len({frame["sha256"] for frame in frames}) > 1, "Word paint did not advance"
    print(f"OK {len(frames)} word frames, click and drag on lyrics")


if __name__ == "__main__":
    main()
