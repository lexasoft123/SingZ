"""Regressions for callback-owned song end and seeks during output changes."""
import argparse
from pathlib import Path
import tempfile
import time

from test_gpui_status_poll import encode, helper, write_stem


def await_status(client, predicate, command="status"):
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        status = client.command(command)
        if predicate(status):
            return status
        time.sleep(0.01)
    raise AssertionError(f"{command} did not report the expected transport state")


def song_end(binary, lanes):
    with helper(binary) as client:
        project = client.project(1, lanes)
        client.command("play")

        def reach_end():
            client.command(f'seek {project["duration"] - 0.06:.3f}')
            # The fake-host observation bypasses the normal command path that
            # notices completion and sends Pause to park desired transport.
            await_status(client, lambda s: s["transportState"] == 4, "test-status")

        reach_end()
        parked = client.command("master 0")
        # Give the queued Pause time to apply using callback telemetry. The
        # first command can still see the native Completed state on its own.
        await_status(client, lambda s: s["baseCallbacks"] >= parked["baseCallbacks"] + 3)
        for command in ("lane 0 0.5 0 0", "cue-gain 1 0", "status"):
            status = client.command(command)
            assert status["transportState"] == 4 and not status["playing"], (
                f"{command} lost natural song end after master", status["transportState"])
        full, _ = client.poll([0, 0, 0])
        lean, _ = client.poll(full["pollCache"])
        assert full["transportState"] == lean["transportState"] == 4

        seek = client.command("seek 2")
        assert seek["transportState"] != 4
        await_status(client, lambda s: abs(s["position"] - 2) < 0.02 and s["transportState"] == 3)
        client.command("play")
        reach_end()
        replay = client.command("play")
        assert replay["transportState"] != 4
        await_status(client, lambda s: s["playing"] and s["position"] < 1)
    print("PASS natural song end survives intervening commands until play or seek")


def extended_song(binary, lanes, longer_lane):
    with helper(binary) as client:
        project = client.project(1, lanes)
        client.command("play")
        old_end = project["duration"]
        client.command(f"seek {old_end - 0.06:.3f}")
        await_status(client, lambda s: s["transportState"] == 4, "test-status")
        ended = client.command("status")
        assert ended["transportState"] == 4

        extended = client.replace([*lanes, longer_lane])
        assert extended["duration"] > old_end
        assert abs(extended["position"] - old_end) < 0.02
        assert extended["transportState"] == 3, (
            "lane extension left the playhead inside a completed song", extended["transportState"])
        assert client.command("status")["transportState"] == 3
        client.command("play")
        await_status(client, lambda s: s["playing"] and s["position"] >= old_end)
    print("PASS extending an ended song resumes from its former end")


def pipeline(client, first, second):
    # Queue the route command before waiting for a seek receipt. The helper
    # will handle both while the seek can still be waiting on its callback.
    client.process.stdin.write(f"{first}\n{second}\n".encode())
    client.process.stdin.flush()
    a, _ = client.read()
    b, _ = client.read()
    assert a["ok"] and b["ok"], (first, a["error"], second, b["error"])
    return a, b


def seek_across_output(binary, lanes):
    alternate = "singz:fake-new-default"
    with helper(binary) as client:
        project = client.project(1, lanes)
        original = project["outputUid"]
        client.command("play")
        client.command("pause")
        client.command("test-default alternate")
        saw_pending = False
        for target, output, rate in ((6, alternate, 44100), (2, original, 48000),
                                     (6, alternate, 44100), (2, original, 48000)):
            before = client.command("status")
            seek, changed = pipeline(client, f"seek {target}", f"output {encode(output)}")
            saw_pending |= seek["seekCount"] == before["seekCount"]
            assert changed["sampleRate"] == rate
            assert abs(changed["position"] - target) < 0.02, (
                f"output swap lost seek to {target}s", changed["position"])
        assert saw_pending, "fixture did not observe a seek waiting for its callback"

    with helper(binary) as client:
        client.project(1, lanes)
        client.command("met-begin 0 1 0.7 1 4 0 0 0")
        client.command("met-apply")
        client.command("play-flat")
        client.command("pause")
        client.command("test-default alternate")
        _, started = pipeline(client, "seek 6", "play")
        assert started["outputUid"] == alternate and started["sampleRate"] == 44100
        heard = await_status(client, lambda s: s["countInHeard"] is not None)["countInHeard"]
        assert abs(heard["landingSeconds"] - 6) < 0.02, ("cross-rate count-in anchor", heard)
    print("PASS queued seek and count-in retain their position across a sample-rate change")


def bounds_across_output(binary, lanes):
    with helper(binary) as client:
        project = client.project(1, lanes)
        original = project["outputUid"]
        alternate = "singz:fake-new-default"
        client.command("seek 1")
        await_status(client, lambda s: s["seekCount"] > 0)
        client.command("region 2 4 0")
        assert client.command("status")["regionStopArmed"]
        client.command("test-default alternate")

        _, changed = pipeline(client, "seek 6", f"output {encode(alternate)}")
        assert abs(changed["position"] - 6) < 0.02
        assert not changed["regionStopArmed"], "seek beyond selection inherited a stop"

        client.command("loop 2 4")
        _, changed = pipeline(client, "seek 7", f"output {encode(original)}")
        assert abs(changed["position"] - 3) < 0.02, (
            "output swap failed to wrap the pending seek into its loop", changed["position"])
    print("PASS route changes derive selection stop and loop wrap from the seek target")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper")
    parser.add_argument("case", choices=("song-end", "extended-song", "seek", "bounds"), nargs="?")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="singz-transport-seams-") as directory:
        source = Path(directory) / "vocals.wav"
        write_stem(source, 6000)
        lanes = [("vocals", source)]
        if args.case in (None, "song-end"):
            song_end(args.helper, lanes)
        if args.case in (None, "extended-song"):
            longer = Path(directory) / "longer.wav"
            write_stem(longer, 4000, seconds=24)
            extended_song(args.helper, lanes, ("longer", longer))
        if args.case in (None, "seek"):
            seek_across_output(args.helper, lanes)
        if args.case in (None, "bounds"):
            bounds_across_output(args.helper, lanes)
