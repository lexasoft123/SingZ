"""Held ordinary and analysis saves, failed saves, song switches and conflicting exports."""
import argparse
import json
import math
import os
import shutil
from pathlib import Path
import struct
import subprocess
import tempfile
import wave

CASES = ("tempo", "transpose", "carry", "add", "rename", "remove", "automatic",
         "switch", "superseded", "failure", "export", "export-switch", "export-working",
         "export-working-rename", "export-quit", "model-blocker", "model-after",
         "helper-failure", "rename-guard", "import-guard")


def tone(path, hz):
    path.parent.mkdir(parents=True, exist_ok=True)
    second = b"".join(struct.pack("<h", round(2000 * math.sin(i * math.tau * hz / 16000)))
                      for i in range(16000))
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        stream.writeframes(second * 4)


def fixture(root, name, automatic=False):
    project = root / "library" / name
    # Deliberately use a legacy filename so an export really does conflict
    # with a Save that would relocate the custom source.
    custom = "stems/custom-legacy-name.wav"
    for file, hz in [("stems/vocals.wav", 220), ("stems/bass.wav", 110), (custom, 330)]:
        tone(project / file, hz)
    settings = {
        "tempo": 1, "transpose": 0, "key": {"pc": 0, "minor": False, "detVersion": 2},
        "training": {"mode": "time", "periodSec": 10, "hear": 1, "sing": 1, "stems": ["vocals"]},
        "custom": [{"id": "custom-harmony", "file": custom, "label": "Harmony", "color": "#a98cff"}],
    }
    if not automatic:
        settings["melody"] = {"detVersion": 4, "hopSec": 0.01, "f0": " ".join(["2400"] * 400)}
    (project / "project.json").write_text(json.dumps({"name": name, "version": 2, "settings": settings}))


def run(app, out, case):
    with tempfile.TemporaryDirectory(prefix="singz-during-save-") as directory:
        root = Path(directory).resolve()
        fixture(root, "Fixture", automatic=case == "automatic")
        fixture(root, "Other")
        if case.startswith("export-working") or case == "import-guard":
            shutil.copytree(root / "library/Fixture", root / "working")
        (root / "home").mkdir()
        (root / "export").mkdir()
        (root / "encode.gate").touch()
        (root / "case").write_text(case)
        picked = root / "picked/Second harmony.wav"
        tone(picked, 440)
        env = {key: value for key, value in os.environ.items() if not key.startswith("SINGZ_")}
        env.update(
            HOME=str(root / "home"), USERPROFILE=str(root / "home"),
            SINGZ_MUTE="1", SINGZ_NO_SYNC="1", SINGZ_NO_SYSTEM_ENGINES="1",
            SINGZ_GPUI_BACKGROUND="1", SINGZ_GPUI_CONFIG_DIR=str(root / "prefs"),
            SINGZ_GPUI_PROJECTS_ROOT=str(root / "library"), SINGZ_GPUI_DURING_SAVE_TEST=str(root),
            SINGZ_GPUI_STEM_EXPORT_GATE=str(root / "encode.gate"),
            SINGZ_GPUI_CUSTOM_TRACK_FILES=json.dumps([str(picked)]),
        )
        log = out / f"{case}.log"
        result = out / f"{case}.json"
        result.unlink(missing_ok=True)
        with log.open("w") as stream:
            code = subprocess.run([str(app)], env=env, stdout=stream, stderr=subprocess.STDOUT,
                                  timeout=60).returncode
        assert code == 0 and (root / "result.json").is_file(), log.read_text()
        if case == "export-quit":
            raw = json.loads((root / "library/Fixture/project.json").read_text())
            settings = raw["settings"]
            assert settings["tempo"] == 1.25 and settings["transpose"] == 4, "Quit lost the export-blocked Save"
            assert settings["training"]["periodSec"] == 20 and settings["tracks"]["vocals"]["volume"] == 0.42
            assert not list((root / "export").iterdir()), "Quit published a canceled export"
            result.write_text(json.dumps(raw))
        else:
            result.write_bytes((root / "result.json").read_bytes())
        print(f"PASS: {case}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--case", choices=CASES, action="append")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    for selected in args.case or CASES:
        run(args.app.resolve(), args.out, selected)
