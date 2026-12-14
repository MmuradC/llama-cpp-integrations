#!/usr/bin/env python3
"""Bundle a built llama-server and the panel into a download-and-run archive.

    python ci/package_release.py --tree llama.cpp --binary <llama-server> \
        --version 1.7.0 --target linux-x86_64 --out dist

`--tree` is a llama.cpp checkout the package has been installed into.
"""

from __future__ import annotations

import argparse
import shutil
import tempfile
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
SKIP = shutil.ignore_patterns(
    "__pycache__", "*.pyc", ".venv", "node_modules", ".install-backup",
    ".install-state.json", "tests", "deploy.sh",
)

UNIX_SCRIPTS = {
    "start-server.sh": '''#!/bin/sh
# usage: ./start-server.sh -m model.gguf [--port N]
here=$(cd "$(dirname "$0")" && pwd)
export LLAMA_ARG_PORT="${LLAMA_ARG_PORT:-${LLAMA_UI_PORT:-8080}}"
exec "$here/bin/llama-server" "$@"
''',
    "start-panel.sh": '''#!/bin/sh
# The panel backend. The first run creates .venv and downloads its dependencies.
set -e
here=$(cd "$(dirname "$0")" && pwd)
export LLAMA_UI_PORT="${LLAMA_UI_PORT:-8080}"
if [ ! -f "$here/.venv/.ready" ]; then
    python3 -m venv "$here/.venv"
    "$here/.venv/bin/python" -m pip install -r "$here/panel/backend/requirements.txt"
    touch "$here/.venv/.ready"
fi
exec "$here/.venv/bin/python" "$here/panel/backend/server.py" "$@"
''',
}

WINDOWS_SCRIPTS = {
    "start-server.cmd": '''@echo off
rem usage: start-server.cmd -m model.gguf [--port N]
setlocal
if not defined LLAMA_UI_PORT set "LLAMA_UI_PORT=8080"
if not defined LLAMA_ARG_PORT set "LLAMA_ARG_PORT=%LLAMA_UI_PORT%"
"%~dp0bin\\llama-server.exe" %*
''',
    "start-panel.cmd": '''@echo off
rem The panel backend. The first run creates .venv and downloads its dependencies.
setlocal
if not defined LLAMA_UI_PORT set "LLAMA_UI_PORT=8080"
if exist "%~dp0.venv\\.ready" goto run
python -m venv "%~dp0.venv" || exit /b 1
"%~dp0.venv\\Scripts\\python.exe" -m pip install -r "%~dp0panel\\backend\\requirements.txt" || exit /b 1
type nul > "%~dp0.venv\\.ready"
:run
"%~dp0.venv\\Scripts\\python.exe" "%~dp0panel\\backend\\server.py" %*
''',
}

RUNNING = '''llama.cpp integrations {version} ({target})

Needs Python 3.10 or newer.{extra}

1. Start the model server:   {server} -m model.gguf
2. In a second terminal:     {panel}
3. Open http://127.0.0.1:8080

Another port: set LLAMA_UI_PORT to it for both programs.

https://github.com/MmuradC/llama-cpp-integrations
'''


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tree", type=Path, required=True)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--out", type=Path, default=Path("dist"))
    args = parser.parse_args()

    windows = args.target.startswith("windows")
    name = f"llama-cpp-integrations-{args.version}-{args.target}"
    args.out.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as staging:
        root = Path(staging) / name
        (root / "bin").mkdir(parents=True)
        shutil.copy2(args.binary, root / "bin" / args.binary.name)
        shutil.copytree(args.tree / "panel", root / "panel", ignore=SKIP)
        shutil.copytree(args.tree / "skills", root / "skills", ignore=SKIP)
        shutil.copy2(PACKAGE_ROOT / "LICENSE", root / "LICENSE")
        shutil.copy2(args.tree / "LICENSE", root / "LICENSE.llama.cpp")

        for filename, text in (WINDOWS_SCRIPTS if windows else UNIX_SCRIPTS).items():
            script = root / filename
            script.write_text(text, encoding="utf-8", newline="\r\n" if windows else "\n")
            script.chmod(0o755)

        extra = (" Also the Microsoft Visual C++ Redistributable." if windows else
                 "\nmacOS: this binary is not signed; run `xattr -dr com.apple.quarantine .` first."
                 if args.target.startswith("macos") else "")
        (root / "RUNNING.txt").write_text(RUNNING.format(
            version=args.version, target=args.target, extra=extra,
            server="start-server.cmd" if windows else "./start-server.sh",
            panel="start-panel.cmd" if windows else "./start-panel.sh",
        ), encoding="utf-8")

        # zip drops the executable bit, so Unix targets get a tarball
        archive = shutil.make_archive(
            str(args.out / name), "zip" if windows else "gztar", staging, name)

    print(archive)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
