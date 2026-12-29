"""Source-level cursor gates for desktop targets a local driver may not have."""
import unittest
from pathlib import Path

from test_modal_scrim_source import SRC, patch_additions


class BusyCursorSourceTest(unittest.TestCase):
    def test_platform_mappings(self):
        cursor = patch_additions("gpui", "src/platform.rs")
        for name in ("progress", "wait"):
            with self.subTest(cursor=name):
                self.assertIn(f"pub fn {name}() -> Self", cursor)
        self.assertIn('#[cfg(not(any(target_os = "linux", target_os = "windows")))]', cursor)
        self.assertEqual(cursor.count("{ Self::Arrow }"), 2)
        windows = patch_additions("gpui_platform_windows", "src/util.rs")
        self.assertRegex(windows, r"CursorStyle::Progress => .*IDC_APPSTARTING")
        self.assertRegex(windows, r"CursorStyle::Wait => .*IDC_WAIT")
        wayland = patch_additions("gpui_platform_linux", "src/linux/wayland.rs")
        self.assertIn("CursorStyle::Progress => Shape::Progress", wayland)
        self.assertIn("CursorStyle::Wait => Shape::Wait", wayland)
        xcursor = patch_additions("gpui_platform_linux", "src/linux/platform.rs")
        self.assertIn('CursorStyle::Progress => &["progress", "left_ptr_watch"', xcursor)
        self.assertIn('CursorStyle::Wait => &["wait", "watch"]', xcursor)

    def test_busy_widgets_request_their_cursor(self):
        cases = (
            ("audio/transport.rs", 'id == "transport-play" && self.starting', "progress"),
            ("ui/header.rs", ".when(stopping,", "wait"),
            ("training/training_running.rs", ".when(!enabled,", "wait"),
        )
        for path, state, cursor in cases:
            with self.subTest(path=path):
                source = (SRC / path).read_text(encoding="utf-8")
                self.assertTrue(any(
                    state in line and f".cursor(CursorStyle::{cursor}())" in line
                    for line in source.splitlines()
                ))


if __name__ == "__main__":
    unittest.main()
