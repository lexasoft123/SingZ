"""Regression guards for the GPU-only modal path including the Windows hardware gate."""
import json
import math
import re
import sys
import unittest
from pathlib import Path

PLAYER = Path(__file__).resolve().parents[2]
SRC = PLAYER / "src"
PATCHES = PLAYER / "vendor-patches"
VIEWPORT = (1600, 1000)
SCALE = 2
OPEN_FOOTPRINT_LIMIT = 15_000_000
OPEN_UI_MS_LIMIT = 16
CYCLES = 60
FLAT_TAIL = 50
GPU_SAMPLES = 240


def measurement_issues(data):
    issues = []
    if (tuple(data["logicalViewport"]), data["scale"], data["profile"]) != (VIEWPORT, SCALE, "release"):
        issues.append("Expected a release run at 1600 × 1000 logical pixels and 2×.")
    if len(data["rounds"]) != CYCLES:
        issues.append(f"Expected {CYCLES} complete open/close cycles.")
    tail = [row["afterGrace"]["footprintMedianBytes"] for row in data["rounds"][-FLAT_TAIL:]]
    if tail and max(tail) != min(tail):
        issues.append(
            f"Last {FLAT_TAIL} closed footprint samples vary by {max(tail) - min(tail)} bytes."
        )
    baseline = data["initial"]["footprintMedianBytes"]
    largest_open = 0
    open_times = []
    for row in data["rounds"]:
        opened = row["withDialog"]["footprintMedianBytes"]
        largest_open = max(largest_open, opened - baseline)
        baseline = row["afterGrace"]["footprintMedianBytes"]
        open_times.append(row["openEventAndSubmit"]["uiMs"])
    if max(largest_open, data["maxOpenFootprintDeltaBytes"]) > OPEN_FOOTPRINT_LIMIT:
        issues.append(f"Open footprint exceeded {OPEN_FOOTPRINT_LIMIT} bytes.")
    if not all(math.isfinite(ms) and 0 <= ms <= OPEN_UI_MS_LIMIT for ms in open_times):
        issues.append(f"Missing, invalid, or over-budget UI open time ({OPEN_UI_MS_LIMIT} ms limit).")
    if data["idleWithDialog"]["redraws"] or data["idleWithoutDialog"]["redraws"]:
        issues.append("The settled window requested redraws.")
    # The hidden run measures command-buffer GPU time instead of presentation.
    for state in ("withoutDialog", "withDialog"):
        frames = data["animatedGpu"].get(state, {}).get("gpuFrameMs") or []
        if len(frames) != GPU_SAMPLES or not all(math.isfinite(ms) and ms > 0 for ms in frames):
            issues.append(f"Expected {GPU_SAMPLES} valid Metal GPU frame times for {state}.")
    return issues


def patch_additions(crate, path):
    """Read the new side of one file’s hunks from the checked-in vendor patch."""
    patch = (PATCHES / f"{crate}.patch").read_text(encoding="utf-8")
    for section in re.split(r"^diff --git ", patch, flags=re.MULTILINE):
        if f"\n+++ b/{path}\n" in section:
            return "\n".join(line[1:] for line in section.splitlines()
                             if line.startswith("+") and not line.startswith("+++ "))
    raise AssertionError(f"{crate}.patch does not contain {path}")


class ModalScrimSourceTest(unittest.TestCase):
    def test_modal_and_drop_use_the_gpu_style_only_on_supported_platforms(self):
        scrim = (SRC / "ui/dialog_scrim.rs").read_text(encoding="utf-8")
        self.assertIn('cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))', scrim)
        self.assertIn("style.backdrop_blur = Some(px(radius));", scrim)
        self.assertIn("style.backdrop_blur_opacity = Some(progress);", scrim)
        self.assertIn("rgba(0x080603d1).into(), 0.62, 8., progress", scrim)
        self.assertIn("rgba(0x0c0905bf).into(), 0.55, 7., 1.", scrim)
        self.assertIn("singz_uikit::modal_scrim()", scrim)
        for name in ("main.rs", "desktop/settings.rs", "library/project_delete_dialog.rs", "desktop/whats_new.rs"):
            self.assertRegex((SRC / name).read_text(encoding="utf-8"),
                             r"crate::dialog_scrim::(?:modal|fade)\(")

    def test_production_effect_has_no_readback_or_intermediate_full_size_copy(self):
        for path in sorted(SRC.rglob("*.rs")):
            text = path.read_text(encoding="utf-8")
            for name in ("render_painted_prefix_to_image", "ModalBackdropCache"):
                self.assertNotIn(name, text, f"{path.relative_to(SRC)} uses {name}")
            if not (path.name.startswith("ui_") or path.stem.endswith("_e2e")):
                self.assertNotIn("render_to_image(", text, f"{path.relative_to(SRC)} reads the scene")

        scene = patch_additions("gpui", "src/scene.rs")
        self.assertRegex(scene, r"DOWNSAMPLE: u32 = 4;")
        width, height = (value * SCALE for value in VIEWPORT)
        expected_texture_bytes = 2 * (width // 4) * (height // 4) * 4
        self.assertEqual(expected_texture_bytes, 3_200_000)
        self.assertLessEqual(expected_texture_bytes, OPEN_FOOTPRINT_LIMIT)

        for crate, module, renderer in (
            ("gpui_platform_apple", "metal_backdrop", "metal_renderer"),
            ("gpui_renderer_wgpu", "wgpu_backdrop", "wgpu_renderer"),
            ("gpui_renderer_d3d11", "backdrop", "directx_renderer"),
        ):
            gpu = patch_additions(crate, f"src/{module}.rs")
            self.assertIn("DOWNSAMPLE", gpu)
            self.assertEqual(gpu.count(".div_ceil(edge)"), 2)
            if crate != "gpui_renderer_d3d11":
                self.assertIn("begin_idle()", gpu)
            for api in ("read_texture_to_image", "getBytes_", "map_async", "MAP_READ",
                        "CopyResource", "CopySubresourceRegion",
                        "waitUntilCompleted", "PollType::Wait", "copy_texture_to_buffer",
                        "blitCommandEncoder", "copyFromTexture", "copy_texture_to_texture"):
                self.assertNotIn(api, gpu)
            integration = patch_additions(crate, f"src/{renderer}.rs")
            # The Metal patch's existing drawable-readback fixture is a test
            # below the renderer implementation.
            production = integration.split("fn scene_composition_matches_on_drawable_offscreen_and_headless_targets(", 1)[0]
            for api in ("blitCommandEncoder", "copyFromTexture", "copy_texture_to_texture"):
                self.assertNotIn(api, production)
            self.assertIn("quads_for_backdrop(", integration)
            if crate == "gpui_renderer_d3d11":
                self.assertIn("BackdropCache::begin_idle", production)
                production = production.split("mod backdrop_tests {", 1)[0]
                for api in ("CopyResource", "CopySubresourceRegion", "D3D11_MAP_READ"):
                    self.assertNotIn(api, production)

    def test_idle_lease_is_bounded(self):
        lease = patch_additions("gpui", "src/backdrop_textures.rs")
        self.assertIn("IDLE_TIMEOUT: Duration = Duration::from_millis(400)", lease)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--measurements":
        result = measurement_issues(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")))
        for issue in result:
            print(issue)
        sys.exit(bool(result))
    unittest.main()
