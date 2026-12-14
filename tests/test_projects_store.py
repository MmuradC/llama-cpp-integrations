import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

try:
    import starlette  # noqa: F401
except ImportError:
    raise unittest.SkipTest("starlette is missing; run this file with panel/backend/.venv/bin/python")


def load():
    spec = importlib.util.spec_from_file_location("projects_store", ROOT / "panel/backend/projects_store.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def change(key, at, value, store="projects"):
    return {"store": store, "id": key, "at": at, "value": value}


class ProjectsStoreTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        os.environ["PROJECTS_STORE"] = str(Path(self.dir.name) / "p.json")
        self.store = load()

    def tearDown(self):
        os.environ.pop("PROJECTS_STORE", None)
        self.dir.cleanup()

    def values(self, reply):
        return {c["id"]: c["value"] for c in reply["changes"]}

    def test_a_second_device_gets_what_the_first_wrote(self):
        first = self.store.sync(0, [change("a", 10, {"name": "one"})])
        other = self.store.sync(0, [])
        self.assertEqual(self.values(other), {"a": {"name": "one"}})
        self.assertEqual(other["epoch"], first["epoch"])
        self.assertEqual(self.store.sync(other["rev"], [])["changes"], [])

    def test_the_later_change_wins_and_a_deletion_stays(self):
        self.store.sync(0, [change("a", 20, {"name": "new"})])
        self.store.sync(0, [change("a", 10, {"name": "old"})])
        self.assertEqual(self.values(self.store.sync(0, [])), {"a": {"name": "new"}})
        self.store.sync(0, [change("a", 30, None)])
        # a device that was offline sends its old copy
        self.store.sync(0, [change("a", 25, {"name": "back"})])
        self.assertEqual(self.values(self.store.sync(0, [])), {"a": None})

    def test_bad_changes_are_ignored(self):
        reply = self.store.sync(0, [change("a", 1, {}, store="other"), {"id": "b"}, "x"])
        self.assertEqual(reply["changes"], [])

    def test_a_device_ahead_of_a_new_file_gets_everything(self):
        self.store.sync(0, [change("a", 1, {"name": "one"})])
        self.assertEqual(len(self.store.sync(999, [])["changes"]), 1)


if __name__ == "__main__":
    unittest.main()
