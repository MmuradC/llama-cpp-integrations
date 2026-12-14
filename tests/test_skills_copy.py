"""Saving a shipped skill makes an own copy that keeps the skill's other files."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "panel" / "backend"))

try:
    import skills_store
except ImportError:  # the panel's own packages are not installed here
    skills_store = None


@unittest.skipIf(skills_store is None, "panel dependencies missing")
class CopyTest(unittest.TestCase):
    def test_other_files_come_along(self):
        with tempfile.TemporaryDirectory() as tmp:
            own, shipped = Path(tmp, "own"), Path(tmp, "shipped")
            Path(shipped, "slice").mkdir(parents=True)
            Path(shipped, "slice", "SKILL.md").write_text("---\nname: slice\n---\n\nsteps\n")
            Path(shipped, "slice", "tool.py").write_text("pass\n")
            before = os.environ.get("SKILLS_DIRS")
            os.environ["SKILLS_DIRS"] = os.pathsep.join([str(own), str(shipped)])
            own.mkdir()

            try:
                saved = skills_store.write_skill("slice", "d", "steps", True)
                self.assertEqual(saved["name"], "slice")
                self.assertTrue(Path(own, "slice", "tool.py").is_file())
                self.assertEqual(Path(shipped, "slice", "SKILL.md").read_text().count("inline"), 0)
            finally:
                if before is None:
                    del os.environ["SKILLS_DIRS"]
                else:
                    os.environ["SKILLS_DIRS"] = before


if __name__ == "__main__":
    unittest.main()
