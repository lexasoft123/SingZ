#!/usr/bin/env python3
"""Drive the native app and the Electron reference side by side, hidden, muted and offline.

    compare.py start DIR            make two identical fixture libraries and launch both apps
    compare.py do DIR SIDE JSON…    send actions to 'native', 'electron' or 'both'
    compare.py pair DIR NAME        screenshot both; NAME.png is Electron | native, plus NAME-electron/-native.png
    compare.py stop DIR             quit both apps

Needs `npm run build` (Electron) and a native build with `--features ui-tests`; VISUAL_APP and VISUAL_HELPER name the native
app and audio helper (default build/visual/app/). VISUAL_NATIVE_ENV and VISUAL_ELECTRON_ENV add variables as JSON.
DIR is a fresh directory owned by the caller. Actions (x, y in window points from the top left):
    {"action":"click","x":100,"y":200}         also "count":2, "button":"right"; native "probe":name, Electron "selector":css
    {"action":"hover",…}  {"action":"drag",…,"toX":300,"toY":200,"hold":true}  {"action":"release",…}
    {"action":"scroll","x":600,"y":400,"dy":300}  {"action":"key","key":"cmd-,"}  {"action":"type","text":"take"}
    {"action":"resize","width":1060,"height":640}  {"action":"state"}  {"action":"eval","js":"…"} (Electron only)
    {"action":"pick","path":"…"}  what the next file, folder or save panel answers (otherwise it is cancelled); no panel, browser
                                  or Finder window ever opens. For Add tracks, use "paths":["…","…"].
    {"action":"file-drag","path":"…","x":640,"y":410}  native-only drag entry. Omit "path" to end the drag inside the test.
Any action takes "waitMs" to let the screen settle (default 150). `state` lists each side's controls with their places.
"""
import argparse, json, math, os, shutil, signal, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "experiments/gpui-player/tests/recording"))
from test_native_voice_takes_ui import take_song_id  # noqa: E402

SAMPLE = ROOT / "mobile/assets/sample"
STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"]
SONG = "Sing with me"
DURATION = 40.8
SIDES = ("electron", "native")


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, args)], check=True)


def detector_versions():
    import re
    def read(file, name):
        return int(re.search(rf"constexpr int {name}\s*=\s*(\d+)", (ROOT / "zcore/include/zcore/legacy" / file).read_text())[1])
    return {"melody": read("melody.h", "kPitchDetectVersion"), "beat": read("beats.h", "kBeatDetectVersion"),
            "key": read("analysis.h", "kKeyDetectVersion")}


def melody(lines):
    """Cents above 55 Hz per 25 ms: one steady note with light vibrato per sung word."""
    hop, scale = .025, [2800, 3000, 3200, 3300, 3500, 3700, 3500, 3200]
    f0 = ["x"] * round(DURATION / hop)
    for index, word in enumerate(w for line in lines for w in line["words"]):
        for i in range(round(word["s"] / hop), min(len(f0), round(word["e"] / hop))):
            f0[i] = str(round(scale[index % len(scale)] + 18 * math.sin(i * hop * 2 * math.pi * 5.5)))
    return hop, " ".join(f0)


def make_song(library, name, stems=STEMS, lyrics=True, analysed=True, custom=None):
    project = library / name
    (project / "stems").mkdir(parents=True)
    doc = json.loads((SAMPLE / "project.json").read_text())
    doc["name"] = name
    for stem in stems:
        shutil.copyfile(SAMPLE / "stems" / f"{stem}.flac", project / "stems" / f"{stem}.flac")
    doc["settings"]["tracks"] = {stem: {"muted": False, "solo": False, "volume": 1} for stem in stems}
    lines = json.loads((SAMPLE / "lyrics.json").read_text())["lines"]
    if lyrics:
        shutil.copyfile(SAMPLE / "lyrics.json", project / "lyrics.json")
    if analysed:
        version, (hop, f0) = detector_versions(), melody(lines)
        beats = [round(i * .6, 3) for i in range(int(DURATION / .6))]
        doc["settings"].update(
            metronome={"click": False, "countInBars": 0, "volume": .7, "accent": True, "grid": True},
            beat={"bpm": 100, "beats": beats, "beatsPerBar": 4, "downbeat": 0, "downbeats": list(range(0, len(beats), 4)),
                  "autoDownbeats": list(range(0, len(beats), 4)), "source": "auto", "detVersion": version["beat"]},
            melody={"detVersion": version["melody"], "hopSec": hop, "f0": f0}, key={"pc": 7, "minor": False, "detVersion": version["key"]})
    ffmpeg("-i", SAMPLE / "stems/vocals.flac", "-i", SAMPLE / "stems/guitar.flac", "-filter_complex", "amix=2", "-b:a", "128k", project / "song.mp3")
    (project / "project.json").write_text(json.dumps(doc, indent=2))
    return project


def seed_take(profile, project, take, start, seconds, created, match):
    folder = profile / "voice-takes" / take_song_id(project)
    folder.mkdir(parents=True, exist_ok=True)
    ffmpeg("-ss", start, "-t", seconds, "-i", SAMPLE / "stems/vocals.flac", "-ac", 1, "-ar", 48000, "-c:a", "pcm_s16le", "-bitexact", folder / f"{take}.wav")
    sidecar = json.loads((ROOT / "experiments/gpui-player/tests/fixtures/voice-takes/gpui-sidecar.json").read_text())
    frames = round(seconds * 48000)
    sidecar.update(takeId=take, songId=folder.name, songTitle=project.name, songArtist="", createdAt=created, startPositionSec=start,
                   durationSec=seconds, name=None, matchPercent=match, monitoring=False, userOffsetSec=0,
                   input={"deviceName": "Fixture microphone", "channelIndex": 0},
                   settings=[{"atSec": 0, "tempo": 1, "transposeSemitones": 0}],
                   effects=[{"id": "pitch-follow", "enabled": True, "params": {"manualOffsetSemitones": 0, "preserveFormants": False}}],
                   anchors=[{"takeFrame": 0, "projectFrame": round(start * 48000)}, {"takeFrame": frames, "projectFrame": round((start + seconds) * 48000)}],
                   audio={"fileName": f"{take}.wav", "format": "wav-pcm16", "byteSize": (folder / f"{take}.wav").stat().st_size, "checksum": None})
    (folder / f"{take}.json").write_text(json.dumps(sidecar))


def make_library(side):
    library, profile = side / "library", side / "profile"
    library.mkdir(parents=True)
    profile.mkdir()
    song = make_song(library, SONG)
    make_song(library, "Two lanes only", ["vocals", "other"])
    make_song(library, "No lyrics yet", lyrics=False)
    make_song(library, "A very long song title that has to be shortened somewhere (Live at the Old Harbour, 1998 Remaster)")
    make_song(library, "Песня на русском")
    make_song(library, "Another evening")
    make_song(library, "Seventh song shows the search")
    seed_take(profile, song, "take-one", 7, 10, "2026-12-20T18:00:00.000Z", 82)
    seed_take(profile, song, "take-two", 12, 16, "2026-12-21T19:30:00.000Z", 91)
    # The song list shows dates: keep them the same on both sides.
    for index, project in enumerate(sorted(library.iterdir())):
        stamp = 1766500000 - index * 86400
        document = json.loads((project / "project.json").read_text())
        document["savedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(stamp))
        (project / "project.json").write_text(json.dumps(document, indent=2))
        for path in [*project.rglob("*"), project]:
            os.utime(path, (stamp, stamp))
    assert len(list(library.glob("*/project.json"))) == 7


def launch(side, folder, command, extra):
    environment = {k: v for k, v in os.environ.items() if not k.startswith("SINGZ_")}
    environment.update(SINGZ_MUTE="1", SINGZ_NO_SYNC="1", **{"SINGZ_LANG": os.environ.get("VISUAL_LANG", "en")}, **extra)
    log = (folder / "app.log").open("w")
    child = subprocess.Popen(command, env=environment, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
    (folder / "pid").write_text(str(child.pid))
    return child


def request(folder, action, timeout=150):
    control = folder / "control"
    (control / "receipt.json").unlink(missing_ok=True)
    (control / "request.tmp").write_text(json.dumps(action))
    (control / "request.tmp").rename(control / "request.json")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if (control / "receipt.json").exists():
            answer = json.loads((control / "receipt.json").read_text())
            if not answer["completed"]:
                raise SystemExit(f"{folder.name}: {answer['error']}")
            return answer.get("detail")
        time.sleep(.02)
    raise SystemExit(f"{folder.name} did not answer; see {folder / 'app.log'}")


def start(root):
    if root.exists() and any(root.iterdir()):
        raise SystemExit("use a fresh directory")
    for name in SIDES:
        make_library(root / name)
        (root / name / "control").mkdir()
    native, electron = root / "native", root / "electron"
    (native / "home").mkdir()
    (native / "tmp").mkdir()
    build = ROOT / "build"
    app = Path(os.environ.get("VISUAL_APP", build / "visual/app/singz-gpui-player")).resolve(strict=True)
    real = Path(os.environ.get("VISUAL_HELPER", build / "visual/app/singz-gpui-audio")).resolve(strict=True)
    # Playback and capture use the helper's fake host; its file jobs run as they are.
    helper = native / "audio-helper"
    helper.write_text(f"""#!/bin/sh
case "${{1:-}}" in
    ''|--output|--provider|--devices) exec '{real}' --test-fake-host "$@" ;;
    *) exec '{real}' "$@" ;;
esac
""")
    helper.chmod(0o700)
    launch("native", native, [str(app)], {
        "HOME": str(native / "home"), "TMPDIR": str(native / "tmp"), "SINGZ_NO_SYSTEM_ENGINES": "1", "SINGZ_GPUI_BACKGROUND": "1",
        "SINGZ_GPUI_TEST_NO_CAPTURE": "1", "SINGZ_GPUI_AUDIO_HELPER": str(helper), "SINGZ_GPUI_CONFIG_DIR": str(native / "profile"),
        "SINGZ_GPUI_PROJECTS_ROOT": str(native / "library"), "SINGZ_PACK_DIR": str(native / "no-pack"), "SINGZ_MODELS_DIR": str(native / "no-models"),
        "HTTPS_PROXY": "http://127.0.0.1:9", "HTTP_PROXY": "http://127.0.0.1:9", "ALL_PROXY": "http://127.0.0.1:9", "NO_PROXY": "127.0.0.1,localhost",
        "SINGZ_GPUI_REMOTE": str(native / "control"), **json.loads(os.environ.get("VISUAL_NATIVE_ENV", "{}"))})
    launch("electron", electron, ["node", str(ROOT / "tests/visual/electron.cjs"), str(electron / "control"), str(electron / "library"), str(electron / "profile")],
           json.loads(os.environ.get("VISUAL_ELECTRON_ENV", "{}")))
    for name in SIDES:
        request(root / name, {"action": "state"})
    # Electron offers its first-run model setup; native keeps it closed when hidden.
    time.sleep(2)
    request(electron, {"action": "eval", "js": "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Skip for now')?.click()", "waitMs": 500})
    print(f"both apps are ready; screenshots go to {root / 'shots'}")


def pair(root, name):
    shots = root / "shots"
    shots.mkdir(exist_ok=True)
    files = {side: shots / f"{name}-{side}.png" for side in SIDES}
    for side, path in files.items():
        request(root / side, {"action": "shot", "path": str(path)})
    ffmpeg("-i", files["electron"], "-i", files["native"], "-filter_complex",
           "[0]scale=-2:1640[a];[1]scale=-2:1640[b];[a]pad=iw+24:ih:0:0:magenta[c];[c][b]hstack", "-frames:v", 1, shots / f"{name}.png")
    print(shots / f"{name}.png")


def alive(group):
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def stop(root):
    for name in SIDES:
        folder = root / name
        if not (folder / "pid").exists():
            continue
        pid = int((folder / "pid").read_text())
        try:
            request(folder, {"action": "quit"}, 10)
        except SystemExit:
            pass
        # SIGTERM first: the Electron driver's watchdog then ends the app it started in a group of its own.
        for wait, blow in ((10, signal.SIGTERM), (5, signal.SIGKILL), (5, None)):
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline and alive(pid):
                time.sleep(.1)
            if not alive(pid):
                break
            if blow:
                os.killpg(pid, blow)
        (folder / "pid").unlink()
    print("stopped")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("start", "do", "pair", "stop"))
    parser.add_argument("dir", type=Path)
    parser.add_argument("rest", nargs="*")
    args = parser.parse_args()
    root = args.dir.resolve()
    if args.command == "start":
        start(root)
    elif args.command == "pair":
        pair(root, args.rest[0])
    elif args.command == "stop":
        stop(root)
    else:
        side, *actions = args.rest
        for text in actions:
            for name in SIDES if side == "both" else (side,):
                print(name, json.dumps(request(root / name, json.loads(text)), ensure_ascii=False))


if __name__ == "__main__":
    main()
