"""Exercise the periodic status cache against the real helper and fake audio host.

Usage: python3 tools/native/test_gpui_status_poll.py NEW_HELPER [OLD_HELPER]
"""
import contextlib
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import wave


# Windows scopes every output ID to its audio provider.
ALTERNATE_OUTPUT = ("wasapi:" if os.name == "nt" else "") + "singz:fake-new-default"


def encode(value):
    return str(value).encode().hex()


def write_stem(path, amplitude, seconds=12):
    rate = 48000
    second = struct.pack("<48000h", *(
        round(amplitude * math.sin(i * math.tau * 220 / rate)) for i in range(rate)
    ))
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        stream.writeframes(second * seconds)


class Helper:
    def __init__(self, process):
        self.process = process

    def read(self):
        raw = self.process.stdout.readline()
        assert raw, "helper exited before replying"
        return json.loads(raw), raw

    def send(self, command):
        self.process.stdin.write(command.encode() + b"\n")
        self.process.stdin.flush()
        return self.read()

    def command(self, command):
        reply, _ = self.send(command)
        assert reply["ok"], (command, reply.get("error"))
        return reply

    def project(self, load, lanes):
        self.command(f"project-begin {load} 1 0 {len(lanes)}")
        for lane, path in lanes:
            self.command(f"project-lane {encode(lane)} {encode(path)}")
        return self.command("project-apply")

    def replace(self, lanes):
        self.command(f"lanes-begin {len(lanes)}")
        for lane, path in lanes:
            self.command(f"lanes-add {encode(lane)} {encode(path)}")
        return self.command("lanes-apply")

    def poll(self, known):
        reply, raw = self.send("status-poll " + " ".join(map(str, known)))
        assert reply["ok"], reply.get("error")
        return reply, raw


@contextlib.contextmanager
def helper(binary, *, advertise=True):
    env = {**os.environ, "SINGZ_MUTE": "1"}
    env.pop("SINGZ_GPUI_STATUS_POLL", None)
    if advertise:
        env["SINGZ_GPUI_STATUS_POLL"] = "1"
    with subprocess.Popen([binary, "--test-fake-host", "--no-stream-lanes"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as process:
        client = Helper(process)
        try:
            startup, _ = client.read()
            assert startup.get("statusPoll", False) == advertise
            yield client
        finally:
            if process.poll() is None:
                try:
                    client.send("quit")
                    process.wait(timeout=10)
                finally:
                    if process.poll() is None:
                        process.kill()


def check_first_poll(client, label, old, expected, failures):
    packet, _ = client.poll(old["pollCache"])
    if "graphSnapshot" not in packet or "peaks" not in packet:
        failures.append(f"{label}: stale visual token accepted")
        packet, _ = client.poll([0, 0, 0])
    else:
        assert packet["pollCache"] != old["pollCache"], f"{label}: unchanged revision"
    for field in ("loadId", "graphGeneration", "laneSetRevision", "carryRevision", "laneIds",
                  "graphSnapshot", "peaks", "peaksValid", "waveformSources", "outputUid"):
        assert packet[field] == expected[field], f"{label}: changed {field}"
    if not failures or not failures[-1].startswith(label + ":"):
        print(f"PASS first poll after {label}", flush=True)
    return packet


def run(binary, lanes):
    failures = []
    with helper(binary) as client:
        project = client.project(1, lanes)
        first = check_first_poll(client, "initial load", {"pollCache": [0, 0, 0]}, project, failures)
        assert first["pollCache"][2] != 0 and all(first["peaksValid"])
        client.command("play")
        old, _ = client.poll([0, 0, 0])
        assert old["playing"]
        small, raw = client.poll(old["pollCache"])
        assert small["playing"]
        assert not {"graphSnapshot", "peaks", "peaksValid", "waveformSources"} & small.keys()
        assert len(raw) < 4000, len(raw)
        print(f"PASS six-stem playing poll size {len(raw)} bytes", flush=True)

        client.command("pause")
        for label, command in (("tempo", "rate 0.8 0"), ("transpose", "rate 0.8 3")):
            client.command(command)
            old = check_first_poll(client, label, old, client.command("status"), failures)

        client.replace(lanes[:-1])
        old = check_first_poll(client, "lane removal", old, client.command("status"), failures)
        client.replace(lanes)
        old = check_first_poll(client, "lane addition", old, client.command("status"), failures)

        replacement = lanes[0][1].with_suffix(".replacement.wav")
        write_stem(replacement, 20000)
        # Move the pinned file aside before reusing its path. Windows can
        # rename the shared-delete source but cannot replace an open target.
        os.rename(lanes[0][1], lanes[0][1].with_suffix(".previous.wav"))
        os.rename(replacement, lanes[0][1])
        client.replace(lanes)
        updated = check_first_poll(client, "same-name source replacement", old, client.command("status"), failures)
        assert updated["waveformSources"][0] != old["waveformSources"][0]
        assert max(updated["peaks"][0]) > 2 * max(old["peaks"][0])
        old = updated

        client.command("carry-begin 1 0 2 1 0")
        client.command(f"carry-lane {encode(lanes[0][0])}")
        client.command("carry-apply")
        old = check_first_poll(client, "Carry", old, client.command("status"), failures)
        assert old["carryRequested"]

        client.command("test-default alternate")
        client.command("output " + encode(ALTERNATE_OUTPUT))
        old = check_first_poll(client, "output swap", old, client.command("status"), failures)
        assert old["outputUid"] == ALTERNATE_OUTPUT
        client.command("play")
        client.command("test-output-loss")
        lost, _ = client.poll(old["pollCache"])
        assert lost["outputDeviceLost"] and not lost["playing"]

    with helper(binary) as client:
        client.project(1, lanes)
        old = check_first_poll(client, "helper restart after device loss", old, client.command("status"), failures)
        client.command("project-unload 1")
        client.project(2, lanes[1:])
        check_first_poll(client, "song switch on the same connection", old, client.command("status"), failures)

    # Two distinct helper processes can have identical graph and lane revision
    # numbers. A foreign token alone must never authorize omission.
    with helper(binary) as client:
        client.project(1, lanes)
        first_process, _ = client.poll([0, 0, 0])
    with helper(binary) as client:
        client.project(1, lanes)
        restarted = check_first_poll(client, "restart with equal revisions", first_process,
                                     client.command("status"), failures)
        assert restarted["pollCache"][1:] == first_process["pollCache"][1:]
    assert not failures, "; ".join(failures)


def compare_status(old, new, lanes):
    replies = []
    for binary in (old, new):
        with helper(binary, advertise=False) as client:
            client.project(1, lanes)
            value, raw = client.send("status")
            assert value["graphSnapshot"] and all(value["peaksValid"])
            # Clock and fake-host allocator counters are process observations.
            raw = re.sub(rb'"cueNowHostNs":"[0-9]+"', b'"cueNowHostNs":"clock"', raw)
            raw = re.sub(rb'("testHeap(?:Blocks|Bytes|Reserved)":)[0-9]+', rb'\g<1>0', raw)
            replies.append(raw)
    assert replies[0] == replies[1], "plain status bytes changed"
    print(f"PASS plain status bytes ({len(replies[0])} bytes with normalized clock)", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="singz-status-poll-") as tmp:
        lanes = [(f"lane-{i}", Path(tmp) / f"stem-{i}.wav") for i in range(6)]
        for index, (_, path) in enumerate(lanes):
            write_stem(path, 2400 + 500 * index)
        if len(sys.argv) > 2:
            compare_status(sys.argv[2], sys.argv[1], lanes)
        run(sys.argv[1], lanes)
