#!/usr/bin/env python3
"""Check an installed package without changing anything.

    python verify.py /path/to/llama.cpp
    python verify.py /path/to/llama.cpp --quiet

Exit code 0 when every installed file still matches the package, the panel
directory is present and the backend imports in its venv (when one exists).
Exit code 1 otherwise, with the failing checks printed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

STATE_NAME = ".install-state.json"


def sha(data: bytes) -> str:
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Verify an integrations-panel installation")
    parser.add_argument("tree", type=Path)
    parser.add_argument("--quiet", action="store_true", help="only print failures and the summary")
    parser.add_argument("--no-ui-dist", action="store_true", help="do not require the embedded UI bundle (installs made with install.py --no-ui-dist)")
    args = parser.parse_args(argv)

    root = args.tree.expanduser().resolve()
    state_path = root / "panel" / STATE_NAME
    failures: list[str] = []
    notes: list[str] = []

    def ok(name: str, condition: bool, detail: str = "") -> None:
        if condition:
            if not args.quiet:
                print(f"ok    {name}" + (f"  [{detail}]" if detail else ""))
        else:
            failures.append(name)
            print(f"FAIL  {name}" + (f"  [{detail}]" if detail else ""))

    if not state_path.is_file():
        print(f"FAIL  installation state missing: {state_path}", file=sys.stderr)
        return 1

    state = json.loads(state_path.read_text(encoding="utf-8"))
    ok("installation state readable", True,
       f"{state.get('package')} {state.get('version')}")

    base = state.get("base_commit", "")
    try:
        head = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"],
                              capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        head = ""
    if head and base:
        ok("checkout is the pinned commit", head.startswith(base[:12]),
           f"{head[:12]} vs {base[:12]}")
    else:
        notes.append("not a git checkout (or git not installed); file hashes still checked")

    for record in state.get("files", []):
        target = root / record["target"]
        if not target.is_file():
            failures.append(f"missing {record['target']}")
            print(f"FAIL  missing {record['target']}")
            continue
        actual = sha(target.read_bytes())
        if record.get("result_sha256") and actual != record["result_sha256"]:
            failures.append(f"changed {record['target']}")
            print(f"FAIL  changed since install: {record['target']}")
        elif not args.quiet:
            print(f"ok    {record['target']}")

    ok("panel directory", (root / "panel" / "backend" / "server.py").is_file())
    ok("panel frontend", (root / "panel" / "frontend" / "RightBar.svelte").is_file())

    dist = root / "ui" / "apps" / "chat" / "dist"
    has_dist = (dist / "index.html").is_file()
    if args.no_ui_dist and not has_dist:
        print("skip  embedded UI bundle  [--no-ui-dist]")
    else:
        ok("embedded UI bundle", has_dist,
           "prebuilt ui/apps/chat/dist" if has_dist else "missing; rebuild with npm or reinstall with ui-dist")

    venv = root / "panel" / "backend" / ".venv"
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if python.is_file():
        probe = (
            "import sys; sys.path.insert(0, %r); import config, server; "
            "print(config.PANEL_VERSION)"
        ) % str(root / "panel" / "backend")
        result = subprocess.run([str(python), "-c", probe], capture_output=True, text=True, timeout=60)
        last_line = (result.stderr.strip().splitlines() or [""])[-1]
        ok("backend imports in its venv", result.returncode == 0,
           result.stdout.strip() or last_line)
    else:
        notes.append("no venv at panel/backend/.venv (run install.py --setup-backend)")

    for note in notes:
        print(f"note  {note}")
    print()
    if failures:
        print(f"verify: {len(failures)} failure(s)")
        return 1
    print("verify: ok")
    return 0


if __name__ == "__main__":
    # Windows prints raise on paths the console code page lacks (piped output is cp1252), after the work was done. Print such characters as escapes.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    raise SystemExit(main(sys.argv[1:]))
