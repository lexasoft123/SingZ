"""The helper's waveform scan: its payload, a changed file, and an app that is gone.

Usage: python3 test_native_waveform_measure.py HELPER
Opens no audio device. The scan holds the read end of a pipe whose write end belongs to the
app; when the app dies, the pipe closes and the scan has to stop by itself.
"""
import argparse
import os
import struct
import subprocess
import tempfile
import wave
from pathlib import Path

TIMEOUT = 60
FLAGS = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}


def scan(helper, *arguments, owner_alive=True):
    child = subprocess.Popen([str(helper), "--measure-waveform", *map(str, arguments)], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **FLAGS)
    try:
        if not owner_alive:
            child.stdin.close()
            child.stdin = None
        reader = child.stdout.read()
        return child.wait(timeout=TIMEOUT), reader
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=TIMEOUT)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("helper", type=Path)
    helper = parser.parse_args().helper.resolve()
    with tempfile.TemporaryDirectory(prefix="singz-waveform-") as folder:
        source = Path(folder) / "vocals.wav"
        with wave.open(str(source), "wb") as audio:
            audio.setparams((2, 2, 48000, 0, "NONE", "not compressed"))
            audio.writeframes(struct.pack("<hh", 8192, -8192) * 48000 * 12)
        code, payload = scan(helper, source)
        assert code == 0 and len(payload) == 32 + 4 * (12_000 + 96), (code, len(payload))
        assert struct.unpack_from("<IIQd", payload) == (48000, 2, 576000, 12.0)
        assert abs(struct.unpack_from("<f", payload, 32)[0] - 0.25) < 1e-6
        assert scan(helper, source, "1:2:3:4:5:6:7:8") == (1, b""), "A replaced file was measured"
        assert scan(helper, source, owner_alive=False) == (1, b""), "The scan outlived the app"
    print("Waveform scan passed")


if __name__ == "__main__":
    main()
