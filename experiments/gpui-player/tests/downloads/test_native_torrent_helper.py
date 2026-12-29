#!/usr/bin/env python3
"""Exercise the GPUI torrent helper through its pipes, with a loopback seeder.

Pass the helper and fixture binaries from a SINGZ_TORRENT_TESTS build.
Pass --release-helper to verify the production command set as well.
"""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


MIB = 1024 * 1024
REQUEST_LIMIT = 64 * 1024
REPLY_LIMIT = MIB
METADATA_FRAME_LIMIT = 24 * MIB
DEADLINE = 10
RELEASE = "12345"


def frame(request):
    return json.dumps(request, separators=(",", ":")).encode()


class Helper:
    def __init__(self, path, root, *, slow_copy=None):
        environment = None
        if slow_copy:
            environment = {**os.environ, "DYLD_INSERT_LIBRARIES": str(slow_copy.resolve())}
        self.child = subprocess.Popen(
            [path, "--root", root],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=environment,
        )
        self.io = ThreadPoolExecutor(max_workers=1)
        self.request_id = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.child.poll() is None:
            self.child.kill()
        self.child.wait(timeout=DEADLINE)
        self.io.shutdown()
        self.child.stdin.close()
        self.child.stdout.close()

    def exchange(self, line):
        self.child.stdin.write(line + b"\n")
        self.child.stdin.flush()
        reply = self.child.stdout.readline(REPLY_LIMIT + 2)
        if not reply.endswith(b"\n") or len(reply) > REPLY_LIMIT + 1:
            raise AssertionError("reply was not a bounded, newline-terminated frame")
        return json.loads(reply)

    def raw(self, line, timeout=DEADLINE):
        return self.io.submit(self.exchange, line).result(timeout)

    def send(self, op, **fields):
        self.request_id += 1
        line = frame({"v": 1, "id": self.request_id, "op": op, **fields})
        return self.io.submit(self.exchange, line)

    def request(self, op, *, timeout=DEADLINE, **fields):
        result = self.send(op, **fields).result(timeout)
        if result.get("v") != 1 or result.get("id") != self.request_id:
            raise AssertionError(f"mismatched reply to {op}")
        return result

    def ok(self, op, **fields):
        reply = self.request(op, **fields)
        if reply.get("ok") is not True:
            raise AssertionError(f"{op} failed: {reply}")
        return reply["data"]

    def shutdown(self, timeout=DEADLINE):
        start = time.monotonic()
        self.ok("shutdown", timeout=timeout)
        self.close_input()
        return time.monotonic() - start

    def close_input(self):
        self.child.stdin.close()
        status = self.child.wait(timeout=DEADLINE)
        if status != 0 or self.child.stdout.read():
            raise AssertionError("helper did not exit cleanly or sent unsolicited output")


class Seeder:
    def __init__(self, directory, *, size=16, kibps=2048):
        self.directory = directory
        self.size = size
        self.kibps = kibps

    def __enter__(self):
        self.child = subprocess.Popen(
            [ARGS.fixture, "seed", self.directory, str(self.size), str(self.kibps)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self.io = ThreadPoolExecutor(max_workers=1)
        startup_timeout = 120 if self.size == 5120 else DEADLINE
        try:
            self.port = int(self.io.submit(self.child.stdout.readline).result(startup_timeout))
        except BaseException:
            self.__exit__(*sys.exc_info())
            raise
        self.metadata = base64.b64encode((self.directory / "album.torrent").read_bytes()).decode()
        return self

    def __exit__(self, kind, *_):
        self.child.stdin.close()
        try:
            if self.child.wait(timeout=DEADLINE) != 0 and kind is None:
                raise AssertionError("loopback seeder exited unsuccessfully")
        finally:
            if self.child.poll() is None:
                self.child.kill()
                self.child.wait(timeout=DEADLINE)
            self.io.shutdown()
            self.child.stdout.close()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def matching_piece_bytes(payload, original, piece_size=32 * 1024):
    with payload.open("rb") as partial, original.open("rb") as full:
        return sum(len(piece) for piece in iter(lambda: full.read(piece_size), b"")
                   if partial.read(piece_size) == piece)


def wait_for(predicate, timeout=30):
    expiry = time.monotonic() + timeout
    while True:
        result = predicate()
        if result:
            return result
        if time.monotonic() >= expiry:
            raise AssertionError(f"condition not met within {timeout}s")
        time.sleep(0.03)


class TorrentHelperTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="singz-torrent-helper-", dir=ARGS.scratch_dir)
        self.addCleanup(directory.cleanup)
        self.scratch = Path(directory.name).resolve()
        self.root = self.scratch / "queue"

    def helper(self, *, root=None, release=False):
        return Helper(ARGS.release_helper if release else ARGS.helper, root or self.root)

    def assert_error(self, reply, code):
        self.assertIs(reply["ok"], False)
        self.assertEqual(reply["error"]["code"], code)

    def test_handshake_and_protocol_errors(self):
        with self.helper() as h:
            self.assert_error(h.request("queue"), "hello-required")
            self.assert_error(h.raw(b'{"v":2,"id":27,"op":"hello"}'), "version-mismatch")
            self.assert_error(h.raw(b'{"v":1,"id":28,"op":"hello","path":"/tmp"}'),
                              "invalid-request")
            hello = h.ok("hello")
            self.assertEqual(hello["protocol"], 1)
            self.assertRegex(hello["sourceStamp"], r"^[0-9a-f]{64}$")
            self.assertIn("test-connect", hello["commands"])
            self.assert_error(h.request("hello"), "invalid-request")
            self.assert_error(h.request("invented"), "unknown-operation")
            for line in (b"", b"{", b"[]", b'{"bad":"\xff"}',
                         b'{"v":1,"id":-1,"op":"queue"}'):
                self.assert_error(h.raw(line), "invalid-request")
            self.assert_error(h.request("start", release="../4", index=0), "invalid-request")
            self.assert_error(h.request("remove", release=RELEASE, index=25000), "invalid-request")
            self.assert_error(h.request("cancel", release=RELEASE), "invalid-request")
            self.assert_error(h.request("consume", release=RELEASE, index=0, path="../file"),
                              "invalid-request")
            self.assert_error(h.request("inspect", release=RELEASE, metadata="ZA=A"),
                              "invalid-metadata")
            self.assertIsNone(h.ok("status"))
            self.assertLess(h.shutdown(), DEADLINE)

    def test_frame_limits(self):
        with self.helper() as h:
            h.ok("hello")
            queue = frame({"v": 1, "id": 900, "op": "queue"})
            self.assertTrue(h.raw(queue.ljust(REQUEST_LIMIT))["ok"])
            too_large = h.raw(queue.ljust(REQUEST_LIMIT + 1))
            self.assert_error(too_large, "frame-too-large")
            self.assertEqual(too_large["id"], 900)
            too_large = h.raw(queue.ljust(METADATA_FRAME_LIMIT + 1))
            self.assert_error(too_large, "frame-too-large")
            self.assertEqual(too_large["id"], 0)
            encoded = base64.b64encode(b"d" * (16 * MIB + 1)).decode()
            self.assert_error(h.request("inspect", release=RELEASE, metadata=encoded),
                              "frame-too-large")
            self.assertTrue(h.request("queue")["ok"])
            h.shutdown()

    def test_second_instance_root_lock_and_eof(self):
        with self.helper() as first:
            first.ok("hello")
            with self.helper() as second:
                self.assert_error(second.request("hello"), "root-busy")
                self.assertNotEqual(second.child.wait(timeout=DEADLINE), 0)
            first.ok("queue")
            start = time.monotonic()
            first.close_input()
            print(f"stdin EOF shutdown {time.monotonic() - start:.3f}s")
        with self.helper() as replacement:
            replacement.ok("hello")
            replacement.shutdown()

    def test_rejects_traversal_links_and_non_files(self):
        with self.helper(root=self.scratch / "missing" / ".." / "escape") as h:
            self.assert_error(h.request("hello"), "invalid-root")
        self.assertFalse((self.scratch / "escape").exists())
        with self.helper(root=Path("relative-root")) as h:
            self.assert_error(h.request("hello"), "invalid-root")
        outside = self.scratch / "outside"
        outside.mkdir()
        sentinel = outside / "sentinel"
        sentinel.write_bytes(b"untouched")
        try:
            self.root.symlink_to(outside, target_is_directory=True)
        except OSError as error:
            if sys.platform == "win32" and error.winerror == 1314:
                self.skipTest("Windows test host cannot create symlinks")
            raise
        with self.helper() as h:
            self.assert_error(h.request("hello"), "invalid-root")
        with self.helper(root=self.root / "nested") as h:
            self.assert_error(h.request("hello"), "invalid-root")
        self.assertFalse((outside / "nested").exists())
        self.root.unlink()
        self.root.mkdir()
        (self.root / "engine.lock").symlink_to(sentinel)
        with self.helper() as h:
            self.assert_error(h.request("hello"), "invalid-root")
        (self.root / "engine.lock").unlink()
        (self.root / "metadata").symlink_to(outside, target_is_directory=True)
        with self.helper() as h:
            self.assert_error(h.request("hello"), "invalid-root")
        self.assertEqual(sentinel.read_bytes(), b"untouched")

    def test_release_cannot_connect_test_peer(self):
        if ARGS.release_helper is None:
            self.skipTest("pass --release-helper to verify the production build")
        with self.helper(release=True) as h:
            self.assertNotIn("test-connect", h.ok("hello")["commands"])
            self.assert_error(h.request("test-connect", port=1), "unknown-operation")
            h.shutdown()

    def test_checkpoint_recovery_and_ready_fixtures(self):
        with Seeder(self.scratch / "fixture") as seed:
            checkpoint = self.root / "resume.bencode"
            with self.helper() as first:
                first.ok("hello")
                listing = first.ok("inspect", release=RELEASE, metadata=seed.metadata)
                self.assertEqual([song["name"] for song in listing["files"]],
                                 ["first.flac", "second.flac"])
                self.assertFalse((self.root / "partial").exists())
                first.ok("start", release=RELEASE, index=0)
                first.ok("start", release=RELEASE, index=1)
                first.ok("test-connect", port=seed.port)

                def progress_at_least(helper, minimum):
                    status = helper.ok("status")
                    self.assertLess(status["done"], status["size"])
                    return status["done"] if status["done"] >= minimum else None

                done = wait_for(lambda: progress_at_least(first, MIB))
                paused = first.ok("pause")
                self.assertEqual(paused["state"], "paused")
                self.assertGreaterEqual(paused["done"], done)
                saved = wait_for(lambda: checkpoint.read_bytes() if checkpoint.exists() else None)
                first.ok("resume")
                first.ok("test-connect", port=seed.port)
                later = wait_for(lambda: progress_at_least(first, paused["done"] + MIB))
                self.assertEqual(checkpoint.read_bytes(), saved)
                print(f"active shutdown {first.shutdown():.3f}s; progress advanced "
                      f"{paused['done']} to {later} bytes after the last checkpoint")
                self.assertEqual(checkpoint.read_bytes(), saved)

            seed_file = seed.directory / "seed/album/first.flac"
            placed = matching_piece_bytes(self.root / "partial" / RELEASE / "0.payload",
                                          seed_file)
            self.assertGreaterEqual(placed, later)
            with self.helper() as restarted:
                restarted.ok("hello")
                restored = restarted.ok("queue")
                self.assertTrue(restored["paused"])
                self.assertEqual([song["state"] for song in restored["downloads"]],
                                 ["paused", "queued"])
                self.assertLessEqual(restored["downloads"][0]["done"], placed)
                restarted.ok("resume")
                restarted.ok("test-connect", port=seed.port)

                def complete():
                    downloads = restarted.ok("queue")["downloads"]
                    return any(song["index"] == 0 and song["state"] == "complete"
                               for song in downloads)

                wait_for(complete, timeout=60)
                kept = restarted.ok("consume", release=RELEASE, index=0)
                original = Path(kept["path"])
                self.assertEqual(digest(original), digest(seed_file))
                restarted.shutdown()

            shutil.copytree(self.root, self.scratch / "missing-ready")
            with self.helper(root=self.scratch / "missing-ready") as missing:
                relative = original.relative_to(self.root)
                (self.scratch / "missing-ready" / relative).unlink()
                missing.ok("hello")
                repaired = missing.ok("queue")["downloads"]
                song = next(song for song in repaired if song["index"] == 0)
                self.assertEqual(song["state"], "error")
                missing.shutdown()

            queue = self.root / "queue.bencode"
            with queue.open("r+b") as output:
                output.truncate(1)  # Damage an actual engine-written queue.
            with self.helper() as repaired:
                repaired.ok("hello")
                still_ready = repaired.ok("consume", release=RELEASE, index=0)
                self.assertEqual(Path(still_ready["path"]), original)
                self.assertTrue((self.root / "queue.bencode.corrupt").is_file())
                repaired.shutdown()

    def test_migrates_legacy_fixture(self):
        subprocess.run([ARGS.fixture, "legacy", self.root], timeout=DEADLINE, check=True)
        with self.helper() as h:
            h.ok("hello")
            queue = h.ok("queue")
            self.assertTrue(queue["paused"])
            self.assertEqual(queue["downloads"][0]["state"], "paused")
            h.shutdown()
        self.assertTrue((self.root / "queue.bencode").is_file())

    @unittest.skipUnless(hasattr(os, "mkfifo"), "interrupting a file write needs a POSIX FIFO")
    def test_deadline_and_kill_during_queue_write(self):
        with Seeder(self.scratch / "fixture", size=1, kibps=0) as seed, self.helper() as h:
            h.ok("hello")
            h.ok("inspect", release=RELEASE, metadata=seed.metadata)
            h.ok("start", release=RELEASE, index=0)
            h.ok("pause")
            queue = self.root / "queue.bencode"
            old_queue = queue.read_bytes()
            checkpoint = self.root / "resume.bencode"
            wait_for(checkpoint.exists)
            temporary = self.root / "queue.bencode.part"
            os.mkfifo(temporary)
            blocked = h.send("start", release=RELEASE, index=1)
            with self.assertRaises(TimeoutError):
                blocked.result(timeout=0.4)
            h.child.kill()
            h.child.wait(timeout=DEADLINE)
            self.assertEqual(queue.read_bytes(), old_queue)
            temporary.unlink()
        with self.helper() as restarted:
            restarted.ok("hello")
            queue = restarted.ok("queue")
            self.assertTrue(queue["paused"])
            self.assertEqual([job["index"] for job in queue["downloads"]], [0])
            restarted.shutdown()

    def test_measure_completion_stall(self):
        if not ARGS.measure_copy:
            self.skipTest("pass --measure-copy to write and transfer a 5 GiB fixture")
        with Seeder(self.scratch / "fixture", size=5120, kibps=0) as seed, \
                Helper(ARGS.helper, self.root, slow_copy=ARGS.slow_copy) as h:
            h.ok("hello")
            h.ok("inspect", release=RELEASE, metadata=seed.metadata)
            h.ok("start", release=RELEASE, index=0)
            h.ok("test-connect", port=seed.port)
            longest = 0.0
            expiry = time.monotonic() + 300
            while time.monotonic() < expiry:
                start = time.monotonic()
                queue = h.ok("queue", timeout=120)
                longest = max(longest, time.monotonic() - start)
                if queue["downloads"][0]["state"] == "complete":
                    break
                self.assertNotEqual(queue["downloads"][0]["state"], "error")
                time.sleep(0.01)
            else:
                self.fail("5 GiB loopback fixture did not finish in 300s")
            kept = h.ok("consume", release=RELEASE, index=0)
            self.assertEqual(digest(Path(kept["path"])),
                             digest(seed.directory / "seed/album/first.flac"))
            if ARGS.slow_copy:
                # The 64 MiB/s shim should hold the engine lock for 80 seconds
                # for a 5 GiB payload. Leave room for the first poll to arrive.
                self.assertGreater(longest, 75.0)
            print(f"5 GiB completion, longest queue call {longest:.3f}s; "
                  f"post-completion shutdown {h.shutdown():.3f}s")

    def test_measure_shutdown_during_copy(self):
        if not ARGS.measure_copy or not ARGS.slow_copy:
            self.skipTest("pass --measure-copy and --slow-copy to time shutdown during a copy")
        with Seeder(self.scratch / "fixture", size=5120, kibps=0) as seed, \
                Helper(ARGS.helper, self.root, slow_copy=ARGS.slow_copy) as h:
            h.ok("hello")
            h.ok("inspect", release=RELEASE, metadata=seed.metadata)
            h.ok("start", release=RELEASE, index=0)
            h.ok("test-connect", port=seed.port)
            exported = self.root / "imports" / f"{RELEASE}-0" / "first.flac"
            temporary = exported.with_suffix(".flac.part")
            wait_for(temporary.exists, timeout=300)
            elapsed = h.shutdown(timeout=120)
            self.assertGreater(elapsed, 75.0)
            self.assertEqual(digest(exported),
                             digest(seed.directory / "seed/album/first.flac"))
            print(f"5 GiB completion, shutdown during paced copy {elapsed:.3f}s")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--helper", type=Path, required=True)
    parser.add_argument("--fixture", type=Path, required=True)
    parser.add_argument("--release-helper", type=Path)
    parser.add_argument("--scratch-dir", type=Path)
    parser.add_argument("--measure-copy", action="store_true")
    parser.add_argument("--slow-copy", type=Path,
                        help="macOS test library that paces the completion copy at 64 MiB/s")
    ARGS, tests = parser.parse_known_args()
    unittest.main(argv=[sys.argv[0], *tests], verbosity=2)
