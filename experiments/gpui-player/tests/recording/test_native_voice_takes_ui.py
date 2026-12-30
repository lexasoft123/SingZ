#!/usr/bin/env python3
"""Muted ADR 0019 WP6 take journeys using the real helper and its fake host."""
import argparse
import array
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import wave


RATE = 48_000
FIRST_CLICK = 120_000
FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "voice-takes"


def take_song_id(project):
    first, second = 0x811C9DC5, 0x01000193
    encoded = f"project:{project.as_posix()}".encode("utf-16-le")
    for offset in range(0, len(encoded), 2):
        code = int.from_bytes(encoded[offset:offset + 2], "little")
        first = ((first ^ code) * 0x01000193) & 0xFFFFFFFF
        second = ((second ^ code) * 0x85EBCA6B) & 0xFFFFFFFF
    return f"song-{first:08x}{second:08x}"


def make_project(library, name, explicit=False):
    project = library / name
    stems = project / "stems"
    stems.mkdir(parents=True)
    with wave.open(str(stems / "vocals.wav"), "wb") as track:
        track.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        audio = array.array("h", [0]) * (RATE * 12)
        audio[FIRST_CLICK] = 28_672
        audio[249_600] = 28_672
        if sys.byteorder == "big":
            audio.byteswap()
        track.writeframes(audio.tobytes())
    settings = {
        "tempo": 1, "transpose": 0, "tracks": {"vocals": {"volume": .7}},
        "metronome": {"click": False, "countInBars": 0, "volume": .7, "accent": True},
        "beat": {"beats": [i / 2 for i in range(24)], "bpm": 120, "beatsPerBar": 4,
                 "downbeat": 0, "downbeats": list(range(0, 24, 4)),
                 "autoDownbeats": list(range(0, 24, 4)), "source": "auto", "detVersion": 23},
        "melody": {"detVersion": 4, "hopSec": .01, "f0": " ".join(["0"] * 1200)},
    }
    doc = {"version": 2, "name": name, "settings": settings, "foreign": {"fixture": True}}
    if explicit:
        graph = Path(__file__).resolve().parents[4] / "tests/shared/native-playback-graph.json"
        graph_bytes = graph.read_bytes()
        (project / "graph.json").write_bytes(graph_bytes)
        doc["graphHash"] = {"format": 1, "size": len(graph_bytes),
                            "md5": hashlib.md5(graph_bytes).hexdigest(), "mtimeMs": 0}
    (project / "project.json").write_text(json.dumps(doc))
    return project


def seed_take(prefs, project, interrupted=False, seconds=None):
    song = take_song_id(project)
    sidecar = json.loads((FIXTURES / "gpui-sidecar.json").read_text())
    take = sidecar["takeId"]
    directory = prefs / "voice-takes" / song
    directory.mkdir(parents=True)
    audio = FIXTURES / "orphan.wav" if interrupted else project / "stems/vocals.wav"
    wav = bytearray(audio.read_bytes())
    if interrupted:
        # A writer killed before finish has PCM with its provisional lengths.
        wav[4:8] = bytes(4)
        wav[40:44] = bytes(4)
    rate = int.from_bytes(wav[24:28], "little")
    if seconds:
        del wav[44 + round(seconds * rate) * 2:]
        wav[4:8] = (len(wav) - 8).to_bytes(4, "little")
        wav[40:44] = (len(wav) - 44).to_bytes(4, "little")
    (directory / f"{take}.wav").write_bytes(wav)
    size = len(wav)
    sidecar.update(songId=song, songTitle=project.name, sampleRate=rate,
                   startPositionSec=0, settings=[{"atSec": 0, "tempo": 1, "transposeSemitones": 0}],
                   userOffsetSec=0, durationSec=0 if interrupted else (size - 44) / (rate * 2),
                   status="recovered" if interrupted else "complete",
                   audio={"fileName": f"{take}.wav", "format": "wav-pcm16", "byteSize": size, "checksum": None})
    sidecar.pop("anchors", None)
    (directory / f"{take}.json").write_text(json.dumps(sidecar))


def peak_frame(path):
    with wave.open(str(path), "rb") as track:
        assert track.getframerate() == RATE and track.getnchannels() == 1
        samples = array.array("h", track.readframes(track.getnframes()))
    if sys.byteorder == "big":
        samples.byteswap()
    frame = max(range(len(samples)), key=lambda index: abs(samples[index]))
    assert abs(samples[frame]) > 4096, f"Fixture impulse is absent from {path.name}"
    return frame


def wrapper(root, helper):
    path = root / "fake-audio"
    # Exec the real helper for every invocation so its owner can always kill
    # and reap it. The cancel stage itself serves a stalled file-only job.
    path.write_text(f"""#!{sys.executable}
import json, os, sys, time
from pathlib import Path
helper = {str(helper)!r}
args = sys.argv[1:]
if args and args[0] == '--measure-waveform' and os.environ.get('SINGZ_GPUI_VOICE_TAKES_STAGE') == 'graph':
    Path(os.environ['SINGZ_GPUI_UI_VOICE_TAKES'], 'waveform-pid.txt').write_text(str(os.getpid()))
    time.sleep(120)
elif args and args[0] == '--conform':
    request_path = Path(args[3])
    request = json.loads(request_path.read_text())
    original = json.loads(json.dumps(request))
    negative = os.environ.get('SINGZ_WP6_NEGATIVE')
    if negative == 'placement':
        request['userOffsetSec'] += .005
    elif negative == 'bypass':
        for effect in request['effects']:
            effect['enabled'] = True
    if request != original:
        request_path.write_text(json.dumps(request))
    with open(os.environ['SINGZ_WP6_CONFORM_LOG'], 'a') as log:
        log.write(json.dumps({{'take': Path(args[1]).stem, 'effects': request['effects']}}) + '\\n')
    if os.environ.get('SINGZ_GPUI_VOICE_TAKES_STAGE') == 'cancel':
        staging = Path(args[2])
        staging.write_bytes(b'partial fixture')
        Path(os.environ['SINGZ_WP6_CONFORM_MARKER']).write_text(str(staging.parent))
        time.sleep(120)
elif not args or args[0] in ('--output', '--provider', '--devices'):
    if '--devices' not in args:
        with open(os.environ['SINGZ_WP6_PLAYBACK_LOG'], 'a') as log:
            log.write(str(os.getpid()) + '\\n')
    args = ['--test-fake-host', *args]
os.execv(helper, [helper, *args])
""")
    path.chmod(0o700)
    return path


def launch(app, stage, out, env, project):
    folder = out / stage
    folder.mkdir()
    environment = {**env, "SINGZ_GPUI_UI_VOICE_TAKES": str(folder),
                   "SINGZ_GPUI_VOICE_TAKES_STAGE": stage, "SINGZ_GPUI_TEST_PROJECT": str(project),
                   "SINGZ_WP6_CONFORM_LOG": str(folder / "conform.jsonl"),
                   "SINGZ_WP6_PLAYBACK_LOG": str(folder / "playback-pids.txt")}
    def foreground():
        if sys.platform == "darwin":
            return subprocess.run(["/usr/bin/lsappinfo", "front"], capture_output=True,
                                  text=True, timeout=2, check=True).stdout.strip()
        return None

    before = foreground()
    with (folder / "app.log").open("w") as log:
        child = subprocess.Popen([str(app)], env=environment, stdout=log,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        try:
            child.wait(timeout=100)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=5)
            raise
    assert child.returncode == 0, (folder / "app.log").read_text()[-5000:]
    assert foreground() == before, "Hidden take driver changed the foreground application"
    try:
        os.killpg(child.pid, 0)
    except ProcessLookupError:
        pass
    else:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        raise AssertionError(f"Take journey left a helper running in {stage}")
    result = json.loads((folder / "result.json").read_text())
    assert "Ok" in result, result
    return result["Ok"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("helper", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--negative", choices=("placement", "bypass"))
    parser.add_argument("--locales-only", action="store_true")
    args = parser.parse_args()
    app, helper = args.app.resolve(strict=True), args.helper.resolve(strict=True)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    assert not any(out.iterdir()), "Use a fresh evidence directory"

    with tempfile.TemporaryDirectory(prefix="singz-voice-takes-ui-") as directory:
        root = Path(directory).resolve()
        library, prefs = root / "library", root / "prefs"
        prefs.mkdir()
        project = make_project(library, "Voice take click fixture")
        graph = make_project(library, "Explicit graph fixture", explicit=True)
        cancellation = make_project(library, "Cancel conform fixture")
        next_song = make_project(library, "No takes fixture")
        recovery = make_project(library, "Interrupted take fixture")
        seed_take(prefs, graph)
        seed_take(prefs, cancellation)
        seed_take(prefs, recovery, interrupted=True)
        assert set(library.iterdir()) == {project, graph, cancellation, next_song, recovery}
        assert peak_frame(project / "stems/vocals.wav") == FIRST_CLICK
        assert all(p.parent == library and (p / "project.json").is_file() for p in library.iterdir())
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        env = {key: value for key, value in os.environ.items() if not key.startswith("SINGZ_")}
        env.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp"), SINGZ_MUTE="1",
                   SINGZ_NO_SYNC="1", SINGZ_NO_SYSTEM_ENGINES="1", SINGZ_LANG="en",
                   SINGZ_GPUI_BACKGROUND="1", SINGZ_GPUI_TEST_NO_CAPTURE="1",
                   SINGZ_GPUI_AUDIO_HELPER=str(wrapper(root, helper)), SINGZ_GPUI_CONFIG_DIR=str(prefs),
                   SINGZ_GPUI_PROJECTS_ROOT=str(library), SINGZ_PACK_DIR=str(root / "missing-pack"),
                   SINGZ_MODELS_DIR=str(root / "missing-models"),
                   SINGZ_WP6_CONFORM_MARKER=str(root / "conform-running"),
                   SINGZ_WP6_NEXT_PROJECT=str(next_song), SINGZ_WP6_NEGATIVE=args.negative or "")
        try:
            if args.locales_only:
                # A pre-existing take, short enough that the message shown
                # while it is prepared has to wrap in every language.
                seed_take(prefs, project, seconds=1.2)
                result = launch(app, "locales", out, env, project)
                rows = result["localizedFits"]
                assert len(rows) == 30 and len({row["locale"] for row in rows}) == 15
                assert all(row["pitch"] and "player.voice." not in row["pitch"] for row in rows)
                assert any(row["preparing"]["label"][1] > 20 for row in rows), "No message had to wrap"
                return
            exercise = launch(app, "exercise", out, env, project)
            aligned = peak_frame(out / "exercise/recorded-click.wav")
            delta_ms = 1000 * (aligned - FIRST_CLICK) / RATE
            assert abs(delta_ms) <= 1, f"Conformed click drift {delta_ms:.3f} ms exceeds 1 ms"
            pid_log = (out / "exercise/playback-pids.txt").read_text().splitlines()
            assert len(pid_log) == 1, f"Take selection restarted the helper: {pid_log}"
            first, second = exercise["first"], exercise["second"]
            cache_folder = Path(first["conformed"]).parent
            assert not (cache_folder.parent / f"{first['take']}.wav").exists()
            assert not (cache_folder.parent / f"{first['take']}.json").exists()
            assert not any(json.loads(path.read_text())["takeId"] == first["take"]
                           for path in cache_folder.glob("*.json")), "Deleted take still has a cache entry"
            assert not Path(first["conformed"]).exists(), "Deleted take still has conformed audio"
            sidecar = json.loads((cache_folder.parent / f"{second['take']}.json").read_text())
            assert sidecar["effects"][0]["id"] == "pitch-follow" and sidecar["effects"][0]["enabled"] is False
            requests = [json.loads(line) for line in (out / "exercise/conform.jsonl").read_text().splitlines()]
            effects = [row["effects"][0]["enabled"] for row in requests if row["take"] == second["take"]]
            assert effects[0] is True and effects[-1] is False, "Bypass did not disable native conform's ordered pitch slot"
            assert hashlib.sha256(Path(second["conformed"]).read_bytes()).digest() != hashlib.sha256(
                Path(exercise["bypassed"]["conformed"]).read_bytes()).digest(), "Bypass did not change offline PCM"
            assert "voice:take" not in (project / "project.json").read_text()
            assert "voice:take" not in exercise["snapshot"]["document"]
            assert set(exercise["snapshot"]["files"]).isdisjoint({"voice:take", "voice-takes", ".conform"})

            restarted = launch(app, "restart", out, env, project)
            assert restarted["take"] == second["take"] and restarted["pitch"] == "Pitch follow off"
            omitted = launch(app, "graph", out, env, graph)
            assert omitted["omission"] == "graph-incompatible"
            assert launch(app, "cancel", out, env, cancellation)["tempRemoved"]
            recovered = launch(app, "recover", out, env, recovery)
            assert recovered["interrupted"] == 0 and recovered["ready"]
            (out / "summary.json").write_text(json.dumps({
                "clickOffsetMs": delta_ms, "helperPid": int(pid_log[0]), "bypassPersisted": True,
                "deleteRemovedFiles": True, "cancelRemovedTemp": True, "recovered": True,
                "explicitGraph": omitted["omission"], "snapshotFiles": exercise["snapshot"]["files"],
                "hidden": True, "muted": True, "fixtureLibraryVerified": True,
            }, indent=2))
        except BaseException:
            shutil.copytree(prefs, out / "fixture-profile", dirs_exist_ok=True)
            raise


if __name__ == "__main__":
    main()
