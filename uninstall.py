#!/usr/bin/env python3
"""Remove an installation made by install.py.

    python uninstall.py /path/to/llama.cpp
    python uninstall.py /path/to/llama.cpp --check
    python uninstall.py /path/to/llama.cpp --force

Restores every file that was replaced from its backup and deletes the files
the package added. A file that changed since install is left alone unless
--force is given: the installer will not silently discard edits it did not
make. The panel directory and ui/apps/chat/dist are restored or removed as a
whole, using the backups recorded at install time.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import sys
from pathlib import Path

STATE_NAME = ".install-state.json"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def norm(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n")


def file_hash(path: Path) -> str:
    try:
        return sha256_bytes(norm(path.read_bytes()))
    except OSError:
        return ""


def rmtree(path: Path) -> None:
    def onerror(func, p, exc_info):
        # read-only files (Windows) need the write bit before deletion
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except OSError:
            raise

    shutil.rmtree(path, onerror=onerror)


def safe(root: Path, relative: str) -> Path:
    rel = Path(relative)
    if rel.is_absolute() or any(part in ("..", "") for part in rel.parts):
        raise SystemExit(f"state file contains an unsafe path: {relative!r}")
    return (root / rel).resolve()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Remove the integrations panel installation")
    parser.add_argument("tree", type=Path)
    parser.add_argument("--check", action="store_true", help="report what would happen, change nothing")
    parser.add_argument("--force", action="store_true", help="proceed even if files changed since install")
    args = parser.parse_args(argv)

    root = args.tree.expanduser().resolve()
    state_path = root / "panel" / STATE_NAME
    if not state_path.is_file():
        print(f"! no installation state at {state_path}", file=sys.stderr)
        return 2
    state = json.loads(state_path.read_text(encoding="utf-8"))

    changed = []
    actions = []
    for record in state.get("files", []):
        target = safe(root, record["target"])
        current = file_hash(target)
        expected = record.get("result_sha256", "")
        backup = record.get("backup") or ""
        if current and expected and current != expected:
            changed.append(record["target"])
            # never overwrite an edit made after install, even with --force
            actions.append(("keep (changed)", target, None))
            continue
        if backup:
            backup_path = safe(root, backup)
            if backup_path.is_file():
                actions.append(("restore", target, backup_path))
            else:
                actions.append(("keep (backup missing)", target, None))
        else:
            actions.append(("delete", target, None))

    panel = root / "panel"
    panel_backup = None
    if state.get("panel_existed") and state.get("panel_backup"):
        candidate = root / state["panel_backup"]
        if candidate.is_dir():
            panel_backup = candidate

    dist = root / "ui" / "apps" / "chat" / "dist"
    dist_backup = None
    ui_state = state.get("ui_dist") or {}
    if ui_state.get("backup"):
        candidate = root / ui_state["backup"]
        if candidate.is_dir():
            dist_backup = candidate

    if changed and not args.force:
        for name in changed:
            print(f"! changed since install: {name}", file=sys.stderr)
        print(f"\nRefusing to uninstall: {len(changed)} file(s) were edited after install.\n"
              "Nothing was changed. Re-run with --force to remove the package anyway\n"
              "(your edits to those files are kept).", file=sys.stderr)
        return 1

    if args.check:
        for action, target, _ in actions:
            print(f"  {action:20s} {target.relative_to(root)}")
        print(f"  {'restore panel backup' if panel_backup else 'remove panel directory':20s} panel/")
        if ui_state.get("installed"):
            print(f"  {'restore dist backup' if dist_backup else 'remove dist':20s} ui/apps/chat/dist/")
        if changed:
            print(f"! {len(changed)} file(s) changed since install"
                  + (" (--force would still remove them)" if not args.force else ""))
        print("check: " + ("incomplete due to changed files" if changed and not args.force else "ok"))
        return 0 if not changed or args.force else 1

    for action, target, backup in actions:
        if action.startswith("keep"):
            print(f"  kept    {target.relative_to(root)}")
            continue
        if action == "restore":
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(backup, target)
            print(f"  restore {target.relative_to(root)}")
        elif action == "delete":
            try:
                target.unlink()
                print(f"  delete  {target.relative_to(root)}")
            except FileNotFoundError:
                pass
            except OSError as exc:
                print(f"! could not delete {target}: {exc}", file=sys.stderr)

    # Remove empty directories the add-only files left behind, but never above
    # the checkout and never a directory that still has content.
    for record in state.get("files", []):
        if record.get("action") != "add":
            continue
        parent = safe(root, record["target"]).parent
        while parent != root and parent.is_dir():
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent

    if panel.is_dir():
        if panel_backup is not None:
            rmtree(panel)
            panel_backup.rename(panel)
            print("  restored the previous panel/ directory")
        else:
            rmtree(panel)
            print("  removed panel/")

    if ui_state.get("installed") and dist.is_dir():
        if dist_backup is not None:
            rmtree(dist)
            dist_backup.rename(dist)
            print("  restored the previous ui/apps/chat/dist")
        elif (dist / ".integrations-dist").is_file():
            rmtree(dist)
            print("  removed ui/apps/chat/dist")

    if changed:
        print(f"\n{len(changed)} file(s) had changed since install and were left in place.")
    print("\nUninstalled. Rebuild llama-server so the embedded UI asset is regenerated.")
    return 0


if __name__ == "__main__":
    # Windows prints raise on paths the console code page lacks (piped output is cp1252), after the work was done. Print such characters as escapes.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    raise SystemExit(main(sys.argv[1:]))
