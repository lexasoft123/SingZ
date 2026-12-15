"""Guard the native modal composition against reintroducing a window snapshot."""
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"


class ModalScrimSourceTest(unittest.TestCase):
    def test_modal_composition_uses_plain_dim_without_capture(self):
        main = (SRC / "main.rs").read_text(encoding="utf-8")
        self.assertIn("singz_uikit::modal_scrim()", main)
        for path in sorted(SRC.rglob("*.rs")):
            text = path.read_text(encoding="utf-8")
            for name in ("render_painted_prefix_to_image", "ModalBackdropCache"):
                self.assertFalse(name in text, f"{path.relative_to(SRC)} uses {name}")


if __name__ == "__main__":
    unittest.main()
