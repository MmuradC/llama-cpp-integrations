#!/usr/bin/env python3
"""Installer/uninstaller tests. Standard library only.

    python3 -I tests/test_installer.py

Each test builds a small synthetic package (the real installer script plus a
handful of overlay files) and a fake llama.cpp checkout, so nothing here
touches the network, git, npm or a real checkout.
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
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent.parent
INSTALL = PACKAGE / "install.py"
UNINSTALL = PACKAGE / "uninstall.py"


def norm(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n")


def sha(data: bytes) -> str:
    return hashlib.sha256(norm(data)).hexdigest()


class Fixture:
    """A package + checkout pair under one temporary directory."""

    def __init__(self, root: Path):
        self.root = root
        self.pkg = root / "pkg"
        self.tree = root / "checkout"
        (self.pkg / "overlay" / "files").mkdir(parents=True)
        (self.pkg / "panel" / "backend").mkdir(parents=True)
        (self.pkg / "panel" / "frontend").mkdir(parents=True)
        (self.pkg / "ui-dist").mkdir()
        shutil.copy2(INSTALL, self.pkg / "install.py")
        shutil.copy2(UNINSTALL, self.pkg / "uninstall.py")
        (self.pkg / "VERSION").write_text("package_version=0.0.1\n", encoding="utf-8")
        (self.pkg / "panel" / "backend" / "server.py").write_text("# backend\n", encoding="utf-8")
        (self.pkg / "panel" / "frontend" / "RightBar.svelte").write_text("<div />\n", encoding="utf-8")
        (self.pkg / "ui-dist" / "index.html").write_text("<html></html>\n", encoding="utf-8")

        # the two probes install.py insists on
        (self.tree / "ui" / "apps" / "chat" / "src").mkdir(parents=True)
        (self.tree / "tools" / "server").mkdir(parents=True)
        self.files: list[dict] = []

    def write_tree(self, relative: str, data: bytes) -> Path:
        path = self.tree / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def add_overlay(self, relative: str, payload: bytes, *, mode: str, base: bytes | None = None,
                    corrupt_result: bool = False) -> None:
        dest = self.pkg / "overlay" / "files" / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(payload)
        entry = {
            "module": "test",
            "target": relative,
            "mode": mode,
            "text": True,
            "base_sha256": sha(base) if base is not None else None,
            "result_sha256": "0" * 64 if corrupt_result else sha(payload),
        }
        self.files.append(entry)

    def seal(self) -> None:
        manifest = {
            "package": "test",
            "package_version": "0.0.1",
            "base": {"commit": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"},
            "modules": {"test": [f["target"] for f in self.files]},
            "files": self.files,
        }
        (self.pkg / "overlay" / "manifest.json").write_text(
            json.dumps(manifest, indent=2), encoding="utf-8"
        )

    def run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-I", str(self.pkg / "install.py"), str(self.tree), *args],
            capture_output=True, text=True, timeout=120,
        )

    def uninstall(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-I", str(self.pkg / "uninstall.py"), str(self.tree), *args],
            capture_output=True, text=True, timeout=120,
        )


class InstallerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="panel-installer-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.f = Fixture(self.tmp)
        self.css_base = b"@import 'tailwindcss';\n@source '.';\n"
        self.css_result = b"@import 'tailwindcss';\n@source '.';\n@source '../../../panel/frontend';\n"
        self.f.write_tree("ui/apps/chat/src/app.css", self.css_base)
        self.f.write_tree("tools/server/server-models.cpp", b"// base cpp\n")
        self.f.add_overlay("ui/apps/chat/src/app.css", self.css_result,
                           mode="replace", base=self.css_base)
        self.f.add_overlay("tools/added/new.txt", b"new\n", mode="add")

    def test_install_adds_and_replaces_with_backup(self) -> None:
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_result)
        self.assertEqual((self.f.tree / "tools/added/new.txt").read_bytes(), b"new\n")
        state = json.loads((self.f.tree / "panel/.install-state.json").read_text())
        self.assertEqual(len(state["files"]), 2)
        backups = list((self.f.tree / "panel/.install-backup").rglob("app.css"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.css_base)

    def test_listen_writes_panel_config_and_keeps_other_keys(self) -> None:
        import importlib.util
        import os
        from unittest import mock
        cfg_dir = self.tmp / "cfg"
        cfg_dir.mkdir()
        (cfg_dir / "config.json").write_text('{"serve_host": "x"}', encoding="utf-8")
        spec = importlib.util.spec_from_file_location("install_under_test", INSTALL)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with mock.patch.dict(os.environ, {"PANEL_CONFIG_DIR": str(cfg_dir)}):
            path = mod.write_listen_config("100.1.2.3", [])
            data = json.loads(path.read_text())
            self.assertEqual(data["panel_host"], "100.1.2.3")
            self.assertEqual(data["serve_host"], "x")
            self.assertIn("http://100.1.2.3:8080", data["allow_origins"])
            self.assertIn("http://127.0.0.1:8080", data["allow_origins"])
            data = json.loads(mod.write_listen_config("0.0.0.0", ["http://a:8080/"]).read_text())
            self.assertEqual(data["allow_origins"][-1], "http://a:8080")
            self.assertNotIn("http://0.0.0.0:8080", data["allow_origins"])

    def test_panel_port_is_written_to_the_config(self) -> None:
        self.f.seal()
        cfg_dir = self.tmp / "cfg-port"
        env = {**os.environ, "PANEL_CONFIG_DIR": str(cfg_dir)}
        result = subprocess.run(
            [sys.executable, "-I", str(self.f.pkg / "install.py"), str(self.f.tree), "--panel-port", "9123"],
            capture_output=True, text=True, timeout=120, env=env,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        data = json.loads((cfg_dir / "config.json").read_text())
        self.assertEqual(data["panel_port"], 9123)
        self.assertNotIn("panel_host", data)  # --listen was not given

    def test_a_write_that_fails_half_way_still_records_the_state(self) -> None:
        # app.css is replaced first; then the add target cannot be created
        # because its parent directory is a file
        self.f.write_tree("tools/added", b"in the way\n")
        self.f.seal()
        result = self.f.run()
        self.assertNotEqual(result.returncode, 0)
        state = json.loads((self.f.tree / "panel/.install-state.json").read_text())
        recorded = {r["target"]: r for r in state["files"]}
        self.assertTrue(recorded["ui/apps/chat/src/app.css"]["backup"])
        # so uninstall can restore what the failed run had already replaced
        (self.f.tree / "tools/added").unlink()
        self.assertEqual(self.f.uninstall().returncode, 0)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_base)

    def test_a_refusal_prints_below_the_plan(self) -> None:
        self.f.write_tree("ui/apps/chat/src/app.css", b"edited by the user\n")
        self.f.seal()
        result = subprocess.run(
            [sys.executable, "-I", str(self.f.pkg / "install.py"), str(self.f.tree)],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=120,
        )
        self.assertNotEqual(result.returncode, 0)
        out = result.stdout
        self.assertLess(out.index("unchanged"), out.index("does not match the pinned"), out)

    def test_second_run_keeps_the_original_backup(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        self.assertEqual(self.f.run().returncode, 0)
        result = self.f.uninstall()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # restored from the first run's backup, not deleted
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_base)
        self.assertFalse((self.f.tree / "tools/added/new.txt").exists())

    def test_upgrade_replaces_files_from_an_earlier_version(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        newer = self.css_result + b"/* 0.0.2 */\n"
        overlay = self.f.pkg / "overlay" / "files"
        (overlay / "ui/apps/chat/src/app.css").write_bytes(newer)
        (overlay / "tools/added/new.txt").write_bytes(b"newer\n")
        self.f.files[0]["result_sha256"] = sha(newer)
        self.f.files[1]["result_sha256"] = sha(b"newer\n")
        (self.f.pkg / "panel/backend/server.py").write_text("# backend 0.0.2\n", encoding="utf-8")
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("upgrade", result.stdout)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), newer)
        self.assertEqual((self.f.tree / "panel/backend/server.py").read_text(), "# backend 0.0.2\n")
        self.assertEqual(self.f.uninstall().returncode, 0)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_base)
        self.assertFalse((self.f.tree / "tools/added/new.txt").exists())

    def test_upgrade_still_refuses_a_hand_edited_file(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        self.f.write_tree("ui/apps/chat/src/app.css", b"edited by hand\n")
        newer = self.css_result + b"/* 0.0.2 */\n"
        (self.f.pkg / "overlay/files/ui/apps/chat/src/app.css").write_bytes(newer)
        self.f.files[0]["result_sha256"] = sha(newer)
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), b"edited by hand\n")

    def test_second_run_is_idempotent(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        second = self.f.run()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertIn("2 unchanged", second.stdout)
        # the backup from the first run is not overwritten by the second
        self.assertEqual(len(list((self.f.tree / "panel/.install-backup").rglob("app.css"))), 1)

    def test_check_writes_nothing(self) -> None:
        self.f.seal()
        result = self.f.run("--check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.f.tree / "panel").exists())
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_base)

    def test_conflict_writes_nothing_and_needs_force(self) -> None:
        self.f.write_tree("ui/apps/chat/src/app.css", b"// user changed this\n")
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 1)
        self.assertIn("does not match the pinned", result.stderr)
        self.assertFalse((self.f.tree / "panel").exists())
        self.assertFalse((self.f.tree / "tools/added/new.txt").exists())
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), b"// user changed this\n")

        forced = self.f.run("--force")
        self.assertEqual(forced.returncode, 0, forced.stdout + forced.stderr)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_result)
        backup = list((self.f.tree / "panel/.install-backup").rglob("app.css"))[0]
        self.assertEqual(backup.read_bytes(), b"// user changed this\n")

    def test_crlf_base_is_matched_and_preserved(self) -> None:
        crlf = self.css_base.replace(b"\n", b"\r\n")
        self.f.write_tree("ui/apps/chat/src/app.css", crlf)
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        installed = (self.f.tree / "ui/apps/chat/src/app.css").read_bytes()
        self.assertIn(b"\r\n", installed)
        self.assertNotIn(b"\n\n", installed.replace(b"\r\n", b"\n"))
        self.assertEqual(sha(installed), sha(self.css_result))

    def test_corrupted_payload_is_refused(self) -> None:
        self.f.files.clear()
        self.f.add_overlay("ui/apps/chat/src/app.css", self.css_result,
                           mode="replace", base=self.css_base, corrupt_result=True)
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 1)
        self.assertIn("payload hash mismatch", result.stderr)
        self.assertFalse((self.f.tree / "panel").exists())

    def test_paths_with_spaces_and_non_ascii(self) -> None:
        self.f.tree = self.tmp / "check out \u03bb"
        shutil.copytree(self.tmp / "checkout", self.f.tree)
        self.f.seal()
        result = self.f.run()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_result)

    def test_ui_dist_install_and_restore(self) -> None:
        dist = self.f.tree / "ui" / "apps" / "chat" / "dist"
        dist.mkdir(parents=True)
        (dist / "index.html").write_text("old\n", encoding="utf-8")
        self.f.seal()
        result = self.f.run("--force")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((dist / "index.html").read_text(), "<html></html>\n")
        self.assertTrue((dist / ".integrations-dist").is_file())

        back = self.f.uninstall()
        self.assertEqual(back.returncode, 0, back.stdout + back.stderr)
        restored = self.f.tree / "ui" / "apps" / "chat" / "dist"
        self.assertEqual((restored / "index.html").read_text(), "old\n")
        self.assertFalse((restored / ".integrations-dist").exists())

    def test_uninstall_restores_and_removes(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        result = self.f.uninstall()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.f.tree / "ui/apps/chat/src/app.css").read_bytes(), self.css_base)
        self.assertFalse((self.f.tree / "tools/added/new.txt").exists())
        self.assertFalse((self.f.tree / "tools/added").exists())
        self.assertFalse((self.f.tree / "panel").exists())

    def test_uninstall_refuses_changed_files_without_force(self) -> None:
        self.f.seal()
        self.assertEqual(self.f.run().returncode, 0)
        edited = self.f.tree / "ui/apps/chat/src/app.css"
        edited.write_text("// my edit after install\n", encoding="utf-8")
        refused = self.f.uninstall()
        self.assertEqual(refused.returncode, 1)
        self.assertIn("Refusing to uninstall", refused.stderr)
        # nothing at all was touched
        self.assertTrue((self.f.tree / "panel").exists())
        self.assertTrue((self.f.tree / "tools/added/new.txt").exists())
        self.assertEqual(edited.read_text(), "// my edit after install\n")

        forced = self.f.uninstall("--force")
        self.assertEqual(forced.returncode, 0, forced.stdout + forced.stderr)
        # the user's edit is kept; the rest of the package is gone
        self.assertEqual(edited.read_text(), "// my edit after install\n")
        self.assertFalse((self.f.tree / "tools/added/new.txt").exists())
        self.assertFalse((self.f.tree / "panel").exists())


class ManifestSafetyTests(unittest.TestCase):
    def test_parent_escape_is_rejected(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="panel-escape-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        f = Fixture(tmp)
        f.write_tree("ui/apps/chat/src/app.css", b"x\n")
        f.write_tree("tools/server/server-models.cpp", b"//\n")
        payload = tmp / "pkg/overlay/files/../evil.txt"
        (tmp / "pkg/overlay/files").mkdir(parents=True, exist_ok=True)
        payload.write_text("evil\n", encoding="utf-8")
        f.files = [{
            "module": "test", "target": "../evil.txt", "mode": "add", "text": True,
            "base_sha256": None, "result_sha256": sha(b"evil\n"),
        }]
        f.seal()
        result = f.run()
        self.assertEqual(result.returncode, 1)
        self.assertIn("not a safe relative path", result.stderr)
        self.assertFalse((tmp / "evil.txt").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
