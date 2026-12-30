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
import sys
import time
import wave

CASES = ("tempo", "transpose", "carry", "add", "rename", "rename-draft", "remove", "automatic",
         "switch", "superseded", "failure", "export", "export-switch", "export-working",
         "export-working-rename", "export-quit", "export-quit-slow-retirement", "model-blocker", "model-after",
         "export-quit-retirement-timeout",
         "editor-tracks-switch", "editor-tracks-quit", "editor-tracks-quit-helper", "editor-tracks-close",
         "helper-failure", "rename-guard", "import-guard", "export-quit-rate",
         "export-quit-editor", "first-save-carry", "first-save-carry-read-failed",
         "first-save-rate-dispatch-failed", "first-save-rate-read-failed",
         "first-save-tracks-write", "first-save-tracks-read", "first-save-tracks-write-failed",
         "first-save-tracks-cancelled", "first-save-tracks-read-failed", "first-save-tracks-quit",
         "first-save-delete-rollback")

REVIEW_CASES = ("first-save-editor-quit-hanging", "editor-tracks-quit-repeat",
                "export-working-quit-timeout", "interrupted-exhausted", "interrupted-output",
                "interrupted-corrupt-media")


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


def first_save_tracks_fixture(root, picked, case):
    working = root / "working"
    metadata = working / "project.json"
    raw = json.loads(metadata.read_text())
    raw["name"] = "New song"
    raw["settings"]["custom"].append({
        "id": "custom-spare", "file": "stems/custom-spare.wav", "label": "Spare", "color": "#a98cff",
    })
    metadata.write_text(json.dumps(raw))
    tone(working / "stems/custom-spare.wav", 550)
    nested = working / "picked/Working harmony.wav"
    tone(nested, 660)
    paths = [picked, nested]
    if case in ("first-save-tracks-write", "first-save-tracks-read"):
        # The writer intentionally skips its private staging members.
        missing = working / ".singz-native-unused/Missing harmony.wav"
        tone(missing, 770)
        paths.append(missing)
    return paths


def check_first_save_tracks(root, picked, case, result):
    project = root / "library/New song"
    raw = json.loads((project / "project.json").read_text())
    custom = raw["settings"]["custom"]
    if case in ("first-save-tracks-read-failed", "first-save-tracks-quit"):
        expected = {"Harmony": 330, "Spare": 550}
    else:
        expected = {"Final harmony": 330, "Second harmony": 440, "Working harmony": 660}
        assert not (project / "stems/custom-spare.wav").exists(), "Removed custom audio is still published"
    assert len(custom) == len(expected), custom
    assert {lane["label"] for lane in custom} == expected.keys(), custom
    for lane in custom:
        # Custom WAVs are copied as-is. Compare the full file to the input tone.
        reference = root / "reference.wav"
        tone(reference, expected[lane["label"]])
        assert (project / lane["file"]).read_bytes() == reference.read_bytes(), lane
    assert picked.is_file(), "The picked external source was consumed"
    if case == "first-save-tracks-quit":
        message = "The queued track changes were not applied."
        assert any(message in log.read_text(encoding="utf-8") for log in (root / "prefs/logs").glob("session-*.log")), (
            "Quit dropped the queue without the ordinary Save diagnostic"
        )
    assert json.loads(result.read_text()) == raw


def run(app, out, case):
    with tempfile.TemporaryDirectory(prefix="singz-during-save-") as directory:
        root = Path(directory).resolve()
        # Rust compares the canonical project directories returned by Windows.
        native_root = str(root)
        if os.name == "nt" and not native_root.startswith("\\\\?\\"):
            native_root = ("\\\\?\\UNC\\" + native_root[2:] if native_root.startswith("\\\\")
                           else "\\\\?\\" + native_root)
        fixture(root, "Fixture", automatic=case == "automatic")
        fixture(root, "Other")
        if case.startswith(("export-working", "first-save-")) or case == "import-guard":
            shutil.copytree(root / "library/Fixture", root / "working")
        (root / "home").mkdir()
        (root / "export").mkdir()
        (root / "encode.gate").touch()
        (root / "case").write_text(case)
        picked = root / "picked/Second harmony.wav"
        tone(picked, 440)
        if case == "editor-tracks-quit-repeat":
            tone(root / "picked/After exit.wav", 550)
        picked_paths = (first_save_tracks_fixture(root, picked, case)
                        if case.startswith("first-save-tracks-") else [picked])
        env = {key: value for key, value in os.environ.items() if not key.startswith("SINGZ_")}
        env.update(
            HOME=str(root / "home"), USERPROFILE=str(root / "home"),
            SINGZ_MUTE="1", SINGZ_NO_SYNC="1", SINGZ_NO_SYSTEM_ENGINES="1",
            SINGZ_GPUI_BACKGROUND="1", SINGZ_GPUI_CONFIG_DIR=str(root / "prefs"),
            SINGZ_GPUI_PROJECTS_ROOT=str(root / "library"), SINGZ_GPUI_DURING_SAVE_TEST=native_root,
            SINGZ_GPUI_STEM_EXPORT_GATE=str(root / "encode.gate"),
            SINGZ_GPUI_CUSTOM_TRACK_FILES=json.dumps([str(path) for path in picked_paths]),
        )
        if case == "export-quit-rate" or case.startswith("first-save-rate"):
            gate = root / "rate.gate"
            gate.touch()
            env["SINGZ_GPUI_RATE_RECEIPT_GATE"] = str(gate)
        if case.startswith("first-save-"):
            for name, key in [("writer", "SINGZ_GPUI_SOURCE_SAVE_PREPARE_GATE"),
                              ("reader", "SINGZ_GPUI_PUBLICATION_READ_GATE")]:
                gate = root / f"{name}.gate"
                gate.touch()
                env[key] = str(gate)
        if case == "first-save-rate-dispatch-failed":
            env["SINGZ_GPUI_PUBLICATION_DISPATCH_FAIL"] = "1"
        if case in ("export-quit-slow-retirement", "export-quit-retirement-timeout", "export-working-quit-timeout"):
            env["SINGZ_GPUI_STEM_EXPORT_HOLD_CANCELLED"] = "1"
        interrupted = root / "prefs/source-work/999999-2-2"
        marker = ".singz-native-source-interrupted-save"
        if case.startswith("interrupted-"):
            shutil.copytree(root / "library/Fixture", interrupted)
            (interrupted / ".source-work-active").touch()
            if case == "interrupted-exhausted":
                (interrupted / "project.json").write_text("invalid project bytes")
                (interrupted / f"{marker}-failed-2").write_text("null")
            else:
                (interrupted / marker).write_text("null")
                if case == "interrupted-output":
                    env["SINGZ_GPUI_AUDIO_HELPER"] = sys.executable
                else:
                    (interrupted / "stems/vocals.wav").write_bytes(b"corrupt vocal stem")
        log = out / f"{case}.log"
        result = out / f"{case}.json"
        result.unlink(missing_ok=True)
        attempts = 4 if case == "interrupted-corrupt-media" else 1
        timeout = 10 if case.startswith("editor-tracks-") or case == "first-save-editor-quit-hanging" else 60
        with log.open("w") as stream:
            for attempt in range(1, attempts + 1):
                if case == "interrupted-corrupt-media":
                    (root / "attempt").write_text(str(attempt))
                    (root / "result.json").unlink(missing_ok=True)
                    if attempt == 4:
                        (interrupted.parent / ".cache.lock").unlink()
                code = subprocess.run([str(app)], env=env, stdout=stream, stderr=subprocess.STDOUT,
                                      timeout=timeout).returncode
                assert code == 0 and (root / "result.json").is_file(), log.read_text()
                if case == "interrupted-corrupt-media":
                    markers = sorted(path.name for path in interrupted.glob(f"{marker}*"))
                    assert markers == [f"{marker}-failed-{min(attempt, 3)}"], (attempt, markers, log.read_text())
                    assert json.loads((root / "result.json").read_text())["exhausted"] == (attempt == 3)
        if case.startswith("export-quit"):
            raw = json.loads((root / "library/Fixture/project.json").read_text())
            settings = raw["settings"]
            if case == "export-quit-retirement-timeout":
                assert settings["tempo"] == 1 and settings["transpose"] == 0, "Save ran before export retirement"
                message = "Export did not release its inputs before the queued Save exit deadline."
                logs = "".join(log.read_text(encoding="utf-8") for log in (root / "prefs/logs").glob("session-*.log"))
                assert logs.count(message) == 1
                assert logs.count("Queued Save did not run before exit.") == 1
                # This fixture holds the worker before encoding. Abandoning it
                # can leave its private staging directory, with no output bytes.
                for stage in (root / "export").iterdir():
                    assert stage.name.startswith(".singz-export-") and stage.is_dir() and not list(stage.iterdir())
                result.write_text(json.dumps(raw))
                print(f"PASS: {case}")
                return
            elif case == "export-quit-rate":
                assert settings["tempo"] == 1.25, "Quit lost the export-blocked Save during the rate handoff"
                assert settings["tracks"]["vocals"]["volume"] == 0.71
            else:
                assert settings["tempo"] == 1.25 and settings["transpose"] == 4, "Quit lost the export-blocked Save"
                assert settings["training"]["periodSec"] == 20 and settings["tracks"]["vocals"]["volume"] == 0.42
            assert not list((root / "export").iterdir()), "Quit published a canceled export"
            result.write_text(json.dumps(raw))
        elif case in ("editor-tracks-quit", "editor-tracks-close", "editor-tracks-quit-repeat"):
            raw = json.loads((root / "library/Fixture/project.json").read_text())
            lanes = raw["settings"]["custom"]
            assert len(lanes) == (3 if case == "editor-tracks-quit-repeat" else 2), "Exit lost a queued Add"
            assert picked.read_bytes() == (root / "library/Fixture" / lanes[1]["file"]).read_bytes()
            assert not (root / "library/Fixture/lyrics.json").exists(), "Exit wrote an unsaved lyrics draft"
            if case == "editor-tracks-quit-repeat":
                assert raw["settings"]["tracks"]["vocals"]["volume"] == 0.62, "The leaving Save lost a newer edit"
                assert (root / "picked/After exit.wav").read_bytes() == (root / "library/Fixture" / lanes[2]["file"]).read_bytes()
            result.write_text(json.dumps(raw))
        elif case == "editor-tracks-quit-helper":
            raw = json.loads((root / "library/Fixture/project.json").read_text())
            assert len(raw["settings"]["custom"]) == 1, "Quit saved the Add after helper loss"
            message = "Could not save queued track changes before exit"
            assert any(message in log.read_text(encoding="utf-8") for log in (root / "prefs/logs").glob("session-*.log"))
            assert not (root / "library/Fixture/lyrics.json").exists(), "Quit wrote an unsaved lyrics draft"
            result.write_text(json.dumps(raw))
        elif case in ("first-save-editor-quit-hanging", "export-working-quit-timeout"):
            elapsed = time.time() - (root / "result.json").stat().st_mtime
            minimum = 2.75 if case == "first-save-editor-quit-hanging" else 4.75
            assert minimum <= elapsed < 8, f"Exit fell outside the existing Save window and cleanup: {elapsed:.3f}s"
            target = json.loads((root / "working" / marker).read_text())
            assert Path(target["dir"]).name == "Fixture", target
            assert len(list((root / "library").glob("*/project.json"))) == 2, "Timed-out Save created a project"
            logs = "".join(log.read_text(encoding="utf-8") for log in (root / "prefs/logs").glob("session-*.log"))
            assert logs.count("Queued Save did not run before exit.") == 1
            result.write_text(json.dumps({"elapsed": elapsed, "target": target}))
        elif case == "interrupted-exhausted":
            assert (interrupted / f"{marker}-failed-3").is_file()
            assert (interrupted / "project.json").read_text() == "invalid project bytes"
            result.write_bytes((root / "result.json").read_bytes())
        elif case == "interrupted-output":
            assert (interrupted / marker).is_file() and not list(interrupted.glob(f"{marker}-failed-*")), (
                "An output failure spent a recovery attempt"
            )
            result.write_bytes((root / "result.json").read_bytes())
        elif case == "interrupted-corrupt-media":
            assert (interrupted / "stems/vocals.wav").read_bytes() == b"corrupt vocal stem"
            logs = "".join(log.read_text(encoding="utf-8") for log in (root / "prefs/logs").glob("session-*.log"))
            assert logs.count("Stopped reopening working copy ") == 1
            result.write_bytes((root / "result.json").read_bytes())
        else:
            result.write_bytes((root / "result.json").read_bytes())
        if case.startswith("first-save-tracks-"):
            check_first_save_tracks(root, picked, case, result)
        print(f"PASS: {case}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--case", choices=CASES + REVIEW_CASES, action="append")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    for selected in args.case or CASES + REVIEW_CASES:
        run(args.app.resolve(), args.out, selected)
