#!/usr/bin/env python3
"""Overlay and package-content tests. Standard library only.

    python3 -I tests/test_overlay.py

These tests do not need a llama.cpp checkout: they validate the manifest and
the payloads that ship in the package. When LLAMA_BASE_TREE points at a
pristine checkout of the pinned commit, the base hashes are verified against
it too (the release procedure runs this check before building the zip).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent.parent
MANIFEST = PACKAGE / "overlay" / "manifest.json"
FILES = PACKAGE / "overlay" / "files"
# build_package.py sits in the package root of this repository; a staged
# package (the zip's contents) keeps it one level up, beside the staging dir
BUILDER = next(
    (p for p in (PACKAGE / "build_package.py", PACKAGE.parent / "build_package.py") if p.is_file()),
    PACKAGE / "build_package.py",
)

KNOWN_MODULES = {
    "panel-shell", "panel-sections", "panel-command-runtime",
    "incognito", "permission-modes", "server-model-hooks",
    "mcp-transport", "tool-budget", "tabs-sidebar",
    "settings", "remote-tools", "providers", "agentic-recovery", "client-tools", "side-sections",
}

# built by concatenation so this file does not contain the needles it forbids
FORBIDDEN = ("/home/" + "use", "/home/" + "murad", "C:\\" + "Users\\", "/" + "Users/")


def norm(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n")


def sha(data: bytes) -> str:
    return hashlib.sha256(norm(data)).hexdigest()


def text_files(root: Path):
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        if "__pycache__" in path.parts or ".venv" in path.parts:
            continue
        try:
            yield path, path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue


class ManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        self.manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        self.entries = self.manifest["files"]

    def test_schema_and_unique_targets(self) -> None:
        self.assertEqual(self.manifest["base"]["commit"],
                         "1579b02545274244eb159d204218d8dfab37baf0")
        targets = [e["target"] for e in self.entries]
        self.assertEqual(len(targets), len(set(targets)), "duplicate target")
        for entry in self.entries:
            with self.subTest(target=entry["target"]):
                self.assertIn(entry["module"], KNOWN_MODULES)
                self.assertIn(entry["mode"], ("add", "replace"))
                self.assertIn("text", entry)
                self.assertRegex(entry["result_sha256"], r"^[0-9a-f]{64}$")
                if entry["mode"] == "add":
                    self.assertIsNone(entry["base_sha256"])
                else:
                    self.assertRegex(entry["base_sha256"], r"^[0-9a-f]{64}$")

    def test_targets_are_safe_and_payloads_exist(self) -> None:
        for entry in self.entries:
            target = Path(entry["target"])
            self.assertFalse(target.is_absolute(), entry["target"])
            self.assertNotIn("..", target.parts, entry["target"])
            payload = FILES / entry["target"]
            self.assertTrue(payload.is_file(), f"missing payload for {entry['target']}")

    def test_payload_hashes_match_manifest(self) -> None:
        for entry in self.entries:
            data = (FILES / entry["target"]).read_bytes()
            actual = sha(data) if entry["text"] else hashlib.sha256(data).hexdigest()
            self.assertEqual(actual, entry["result_sha256"], entry["target"])

    def test_base_hashes_against_pristine_tree(self) -> None:
        base = os.environ.get("LLAMA_BASE_TREE")
        if not base:
            self.skipTest("set LLAMA_BASE_TREE to a pristine checkout to verify base hashes")
        root = Path(base)
        for entry in self.entries:
            if entry["mode"] != "replace":
                continue
            path = root / entry["target"]
            self.assertTrue(path.is_file(), entry["target"])
            data = path.read_bytes()
            actual = sha(data) if entry["text"] else hashlib.sha256(data).hexdigest()
            self.assertEqual(actual, entry["base_sha256"], entry["target"])

    def test_no_live_host_paths_in_payloads(self) -> None:
        for path, text in text_files(FILES):
            for needle in FORBIDDEN:
                if needle in text:
                    # /Users/YOU is a documented example, not a real home dir
                    for line in text.splitlines():
                        if needle in line and "YOU" not in line:
                            self.fail(f"{path.relative_to(PACKAGE)} contains {needle}: {line.strip()}")

    def test_no_live_host_paths_in_panel_and_scripts(self) -> None:
        roots = [PACKAGE / "panel", PACKAGE / "tests", PACKAGE / "examples"]
        for root in roots:
            for path, text in text_files(root):
                for needle in FORBIDDEN:
                    if needle in text:
                        for line in text.splitlines():
                            if needle in line and "YOU" not in line:
                                self.fail(f"{path.relative_to(PACKAGE)} contains {needle}: {line.strip()}")


class PackageTests(unittest.TestCase):
    def test_version_and_layout(self) -> None:
        version = (PACKAGE / "VERSION").read_text(encoding="utf-8")
        self.assertIn("package_version=", version)
        for required in ("install.py", "verify.py", "uninstall.py", "README.md",
                         "config.example.json", "overlay/manifest.json", "panel/backend/server.py",
                         "panel/frontend/RightBar.svelte"):
            self.assertTrue((PACKAGE / required).exists(), required)

    def test_every_version_number_agrees(self) -> None:
        version = next(line.split("=", 1)[1].strip()
                       for line in (PACKAGE / "VERSION").read_text(encoding="utf-8").splitlines()
                       if line.startswith("package_version="))
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        self.assertEqual(manifest["package_version"], version, "overlay/manifest.json")
        config = (PACKAGE / "panel" / "backend" / "config.py").read_text(encoding="utf-8")
        self.assertIn(f'PANEL_VERSION = "{version}"', config, "panel/backend/config.py")

    def test_builder_produces_a_clean_archive(self) -> None:
        if not (PACKAGE / "ui-dist" / "index.html").is_file():
            self.skipTest("ui-dist is not built in this staging tree")
        if not BUILDER.is_file():
            self.skipTest("build_package.py is not beside the package")
        tmp = Path(tempfile.mkdtemp(prefix="panel-zip-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        result = subprocess.run(
            [sys.executable, "-I", str(BUILDER), "--source", str(PACKAGE), "--out", str(tmp)],
            capture_output=True, text=True, timeout=300,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        archives = list(tmp.glob("llama-cpp-integrations-*.zip"))
        self.assertEqual(len(archives), 1)
        archive = archives[0]
        self.assertTrue((tmp / "SHA256SUMS").is_file())
        self.assertTrue((tmp / f"{archive.name}.sha256").is_file())

        root = archive.stem
        with zipfile.ZipFile(archive) as zf:
            names = zf.namelist()
            self.assertTrue(names)
            for name in names:
                self.assertFalse(name.startswith("/"), name)
                self.assertFalse(name.startswith("../"), name)
                self.assertTrue(name.startswith(root + "/"), name)
                self.assertNotIn(FORBIDDEN[0], name)
                self.assertNotIn("build_package.py", name)
            required = {f"{root}/install.py", f"{root}/overlay/manifest.json",
                        f"{root}/ui-dist/index.html", f"{root}/panel/backend/server.py"}
            self.assertTrue(required <= set(names), required - set(names))

        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        self.assertIn(digest, (tmp / "SHA256SUMS").read_text())


if __name__ == "__main__":
    unittest.main(verbosity=2)
