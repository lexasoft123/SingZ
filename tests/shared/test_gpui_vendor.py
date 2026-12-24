"""Regression tests for scripts/gpui-vendor.py, using a tiny fake crate built in a temp dir.

Run: /opt/homebrew/bin/python3.13 -m unittest tests.shared.test_gpui_vendor
Set SINGZ_GPUI_VENDOR_SCRIPT to point the suite at another copy of the script
(used to prove each test fails against a deliberately broken script).
"""
from __future__ import annotations
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(os.environ.get("SINGZ_GPUI_VENDOR_SCRIPT") or Path(__file__).resolve().parents[2] / "scripts" / "gpui-vendor.py")
PATCH = (
    "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n"
    "@@ -1 +1 @@\n-pub fn a() {}\n+pub fn b() {}\n"
)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def crate_archive(extra_members=()):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in (("fake-1.0.0/Cargo.toml", b'[package]\nname = "fake"\n'),
                           ("fake-1.0.0/src/lib.rs", b"pub fn a() {}\n"), *extra_members):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class VendorScriptTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.patches = self.tmp / "patches"
        self.registry = self.tmp / "registry"
        self.out = self.tmp / "out"
        (self.registry / "fake").mkdir(parents=True)
        self.patches.mkdir()
        self.write_fixture(crate_archive(), PATCH)

    def write_fixture(self, archive: bytes, patch: str, patch_sha: str | None = None):
        (self.registry / "fake" / "fake-1.0.0.crate").write_bytes(archive)
        (self.patches / "fake.patch").write_bytes(patch.encode())
        self.archive_sha = sha(archive)
        lock = {"schema": 1, "registry": self.registry.as_uri(), "crates": [{
            "name": "fake", "version": "1.0.0", "archive_sha256": self.archive_sha,
            "patch": "fake.patch", "patch_sha256": patch_sha or sha(patch.encode())}]}
        (self.patches / "vendor.lock").write_text(json.dumps(lock))

    def run_script(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), "--patches", str(self.patches), "--out", str(self.out), *args],
                              capture_output=True, text=True)

    def lib(self) -> Path:
        return self.out / "fake" / "src" / "lib.rs"

    def test_materializes_patched_tree(self):
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.lib().read_text(), "pub fn b() {}\n")

    def test_patch_applies_when_out_is_inside_a_git_repo(self):
        # `git apply` skips every path (exit 0) when run inside a surrounding repository.
        repo = self.tmp / "repo"
        (repo / "player").mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        self.out = repo / "player" / "vendor"
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.lib().read_text(), "pub fn b() {}\n")

    def test_patch_sha_mismatch_is_refused(self):
        self.write_fixture(crate_archive(), PATCH, patch_sha="0" * 64)
        r = self.run_script()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("does not match vendor.lock", r.stderr)
        self.assertFalse(self.lib().exists())

    def test_check_refuses_an_unpinned_or_missing_patch_for_a_fresh_tree(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.run_script('--check').returncode, 0)
        patch = self.patches / 'fake.patch'
        patch.write_bytes(PATCH.encode() + b'\n')
        changed = self.run_script('--check')
        self.assertEqual(changed.returncode, 1)
        self.assertIn('fake.patch does not match vendor.lock', changed.stderr)
        patch.unlink()
        missing = self.run_script('--check')
        self.assertEqual(missing.returncode, 1)
        self.assertIn('Missing pinned GPUI patch: fake.patch', missing.stderr)
        self.assertEqual(self.lib().read_text(), 'pub fn b() {}\n')

    def test_tampered_archive_is_refused(self):
        self.write_fixture(crate_archive(), PATCH)
        (self.registry / "fake" / "fake-1.0.0.crate").write_bytes(crate_archive([("fake-1.0.0/extra.rs", b"evil")]))
        r = self.run_script()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("SHA256 mismatch", r.stderr)
        self.assertFalse((self.out / "fake").exists())

    def test_member_escaping_prefix_is_refused(self):
        for name in ("fake-1.0.0/../escaped.txt", "other-1.0.0/x.txt", "/abs.txt"):
            with self.subTest(member=name):
                self.write_fixture(crate_archive([(name, b"x")]), PATCH)
                r = self.run_script()
                self.assertNotEqual(r.returncode, 0)
                self.assertRegex(r.stderr, "unsafe archive member|unexpected archive member")
                self.assertFalse((self.out / "fake").exists())
                self.assertFalse((self.tmp / "escaped.txt").exists())

    def test_second_run_does_nothing(self):
        self.assertEqual(self.run_script().returncode, 0)
        before = self.lib().stat().st_mtime_ns
        (self.registry / "fake" / "fake-1.0.0.crate").unlink()  # a second run must not need the network
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("up to date", r.stdout)
        self.assertEqual(self.lib().stat().st_mtime_ns, before)

    def test_check_exit_codes(self):
        self.assertEqual(self.run_script("--check").returncode, 1, "missing tree")
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.run_script("--check").returncode, 0, "fresh tree")
        # lock moved on (new patch) -> stale
        newer = PATCH.replace("fn b", "fn c")
        self.write_fixture(crate_archive(), newer)
        self.assertEqual(self.run_script("--check").returncode, 1, "stale tree")

    def test_edited_tree_is_caught_and_not_overwritten(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.lib().write_text("pub fn hacked() {}\n")
        self.assertEqual(self.run_script("--check").returncode, 1)
        r = self.run_script()
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(self.lib().read_text(), "pub fn hacked() {}\n")
        self.assertEqual(self.run_script("--force").returncode, 0)
        self.assertEqual(self.lib().read_text(), "pub fn b() {}\n")

    def test_update_patch_round_trips(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.lib().write_text("pub fn edited() {}\n")
        r = self.run_script("--update-patch", "fake")
        self.assertEqual(r.returncode, 0, r.stderr)
        patch = (self.patches / "fake.patch").read_bytes()
        lock = json.loads((self.patches / "vendor.lock").read_text())
        self.assertEqual(lock["crates"][0]["patch_sha256"], sha(patch))
        self.assertEqual(self.run_script("--check").returncode, 0)
        # fresh materialization from the regenerated patch reproduces the edit ...
        self.out = self.tmp / "out2"
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.lib().read_text(), "pub fn edited() {}\n")
        # ... and regenerating from that tree gives the identical patch.
        self.assertEqual(self.run_script("--update-patch", "fake").returncode, 0)
        self.assertEqual((self.patches / "fake.patch").read_bytes(), patch)


class PendingPatchTest(unittest.TestCase):
    """A crate whose SingZ patch is not ported yet: extracted pristine, flagged, refused by the release gate."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.patches = self.tmp / "patches"
        self.registry = self.tmp / "registry"
        self.out = self.tmp / "out"
        (self.registry / "fake").mkdir(parents=True)
        self.patches.mkdir()
        self.archive = crate_archive()
        (self.registry / "fake" / "fake-1.0.0.crate").write_bytes(self.archive)
        self.write_lock({"name": "fake", "version": "1.0.0", "archive_sha256": sha(self.archive), "patch_pending": True})

    def write_lock(self, *crates):
        lock = {"schema": 1, "registry": self.registry.as_uri(), "crates": list(crates)}
        (self.patches / "vendor.lock").write_text(json.dumps(lock))

    def run_script(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), "--patches", str(self.patches), "--out", str(self.out), *args],
                              capture_output=True, text=True)

    def lib(self) -> Path:
        return self.out / "fake" / "src" / "lib.rs"

    def test_pending_crate_is_extracted_unpatched_and_flagged(self):
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.lib().read_text(), "pub fn a() {}\n")
        self.assertIn("PATCH PENDING", r.stdout)
        self.assertEqual(list(self.patches.glob("*.patch")), [], "materializing must not invent a patch")

    def test_release_gate_refuses_pending_but_development_form_allows_it(self):
        self.assertEqual(self.run_script().returncode, 0)
        gate = self.run_script("--check")
        self.assertEqual(gate.returncode, 1, "plain --check is the release gate")
        self.assertIn("fake: patch pending", gate.stdout)
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 0)

    def test_allow_pending_does_not_hide_missing_stale_or_edited_trees(self):
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 1, "missing tree")
        self.assertEqual(self.run_script().returncode, 0)
        self.lib().write_text("pub fn hacked() {}\n")
        r = self.run_script("--check", "--allow-pending")
        self.assertEqual(r.returncode, 1, "edited pending tree")
        self.assertIn("edited", r.stdout)
        self.assertEqual(self.run_script().returncode, 1, "a plain run never overwrites the edit")
        self.assertEqual(self.lib().read_text(), "pub fn hacked() {}\n")

    def test_allow_pending_outside_check_is_a_usage_error(self):
        self.assertNotEqual(self.run_script("--allow-pending").returncode, 0)

    def test_pending_does_not_mask_a_patched_crate_going_stale(self):
        patched = {"name": "fake", "version": "1.0.0", "archive_sha256": sha(self.archive),
                   "patch": "fake.patch", "patch_sha256": sha(PATCH.encode())}
        (self.patches / "fake.patch").write_bytes(PATCH.encode())
        self.write_lock(patched)
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.run_script("--check").returncode, 0, "a fully patched lock passes the gate")
        self.write_lock({**patched, "patch_sha256": "0" * 64})
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 1)

    def test_malformed_entries_are_refused(self):
        base = {"name": "fake", "version": "1.0.0", "archive_sha256": sha(self.archive)}
        for entry in ({**base}, {**base, "patch_pending": True, "patch": "fake.patch", "patch_sha256": "0" * 64},
                      {**base, "patch": "fake.patch"}):
            with self.subTest(entry=sorted(entry)):
                self.write_lock(entry)
                self.assertNotEqual(self.run_script().returncode, 0)
                self.assertNotEqual(self.run_script("--check").returncode, 0)

    def test_update_patch_ports_a_pending_crate_and_clears_the_flag(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.lib().write_text("pub fn ported() {}\n")
        r = self.run_script("--update-patch", "fake")
        self.assertEqual(r.returncode, 0, r.stderr)
        entry = json.loads((self.patches / "vendor.lock").read_text())["crates"][0]
        self.assertNotIn("patch_pending", entry)
        self.assertEqual(entry["patch"], "fake.patch")
        self.assertEqual(entry["patch_sha256"], sha((self.patches / "fake.patch").read_bytes()))
        self.assertEqual(self.run_script("--check").returncode, 0, "the release gate passes once patched")
        self.out = self.tmp / "fresh"
        self.assertEqual(self.run_script().returncode, 0)
        self.assertEqual(self.lib().read_text(), "pub fn ported() {}\n")

    def test_update_patch_refuses_an_unchanged_tree_and_keeps_it_pending(self):
        self.assertEqual(self.run_script().returncode, 0)
        before = (self.patches / "vendor.lock").read_text()
        r = self.run_script("--update-patch", "fake")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("no patch to record", r.stderr)
        self.assertEqual((self.patches / "vendor.lock").read_text(), before)
        self.assertEqual(list(self.patches.glob("*.patch")), [])
        self.assertEqual(self.run_script("--check").returncode, 1)

    def test_tampered_archive_is_refused_for_a_pending_crate(self):
        (self.registry / "fake" / "fake-1.0.0.crate").write_bytes(crate_archive([("fake-1.0.0/extra.rs", b"evil")]))
        r = self.run_script()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("SHA256 mismatch", r.stderr)
        self.assertFalse((self.out / "fake").exists())

    def other_lock(self):
        """Switch the lock to a different crate set, as a checkout of another branch would."""
        (self.registry / "fake2").mkdir()
        # the same crate content under another name needs its own archive prefix
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, data in (("fake2-1.0.0/Cargo.toml", b'[package]\nname = "fake2"\n'),
                               ("fake2-1.0.0/src/lib.rs", b"pub fn a() {}\n")):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
        (self.registry / "fake2" / "fake2-1.0.0.crate").write_bytes(buf.getvalue())
        self.write_lock({"name": "fake2", "version": "1.0.0", "archive_sha256": sha(buf.getvalue()), "patch_pending": True})

    def test_tree_of_a_previous_lock_is_an_orphan_and_is_pruned(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.other_lock()
        gate = self.run_script("--check", "--allow-pending")
        self.assertEqual(gate.returncode, 1, "a stale tree from another lock must not pass --check")
        self.assertIn("fake: orphan", gate.stdout)
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse((self.out / "fake").exists())
        self.assertTrue((self.out / "fake2" / "src" / "lib.rs").is_file())
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 0)

    def test_edited_orphan_is_kept_unless_forced(self):
        self.assertEqual(self.run_script().returncode, 0)
        self.lib().write_text("pub fn mine() {}\n")
        self.other_lock()
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("edited; kept", r.stdout)
        self.assertEqual(self.lib().read_text(), "pub fn mine() {}\n")
        self.assertEqual(self.run_script("--force").returncode, 0)
        self.assertFalse((self.out / "fake").exists())

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlinked_trees_are_never_followed_or_removed(self):
        self.assertEqual(self.run_script().returncode, 0)
        elsewhere = self.tmp / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / ".singz-vendor-stamp").write_text("a:b:c\n")
        (elsewhere / "keep.txt").write_text("x")
        (self.out / "link").symlink_to(elsewhere, target_is_directory=True)
        r = self.run_script("--force")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((elsewhere / "keep.txt").is_file())
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 0)

    def test_unstamped_directories_are_never_touched(self):
        self.assertEqual(self.run_script().returncode, 0)
        (self.out / "notes").mkdir()
        (self.out / "notes" / "keep.txt").write_text("x")
        self.assertEqual(self.run_script("--force").returncode, 0)
        self.assertEqual(self.run_script("--check", "--allow-pending").returncode, 0)
        self.assertTrue((self.out / "notes" / "keep.txt").is_file())


if __name__ == "__main__":
    unittest.main()
