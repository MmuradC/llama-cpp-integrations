#!/usr/bin/env python3
"""Zip the staged package reproducibly and emit its checksums.

    python build_package.py --source /path/to/package --out dist

`--source` is a directory laid out like the package (install.py, overlay/,
panel/, ui-dist/, tests/, ...). Every file is added with a fixed timestamp and
file mode, in sorted order, so building the same staging directory twice
produces byte-identical archives. The maintainer-only files (this script,
dist/) are not included.

The version is read from VERSION in the source directory, which must contain
a line `package_version=...`.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import zipfile
from pathlib import Path

EXCLUDE_NAMES = {".git", ".github", "dist", "__pycache__", ".venv", "node_modules", ".DS_Store"}
EXCLUDE_SUFFIXES = (".pyc",)
FIXED_DATE = (2026, 1, 1, 0, 0, 0)
NAME = "llama-cpp-integrations"


def version_of(source: Path) -> str:
    try:
        for line in (source / "VERSION").read_text(encoding="utf-8").splitlines():
            if line.startswith("package_version="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    raise SystemExit("VERSION is missing or has no package_version= line")


def excluded(rel: Path) -> bool:
    if any(part in EXCLUDE_NAMES for part in rel.parts):
        return True
    if any(part.startswith(".install-backup") for part in rel.parts):
        return True
    return rel.name.endswith(EXCLUDE_SUFFIXES) or ".bak" in rel.name


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Build the integrations-panel zip")
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parent,
                        help="staged package directory")
    parser.add_argument("--out", type=Path, default=Path("dist"), help="output directory")
    args = parser.parse_args(argv)

    source = args.source.expanduser().resolve()
    out = args.out.expanduser().resolve()
    if not (source / "install.py").is_file() or not (source / "overlay" / "manifest.json").is_file():
        print(f"! {source} is not a staged package (install.py / overlay/manifest.json missing)",
              file=sys.stderr)
        return 2
    if not (source / "ui-dist" / "index.html").is_file():
        print("! ui-dist/index.html is missing: build the UI first (python install.py <llama.cpp tree> --build-ui, "
              "then copy <tree>/ui/apps/chat/dist to ui-dist/); the release workflow does this",
              file=sys.stderr)
        return 2

    version = version_of(source)
    out.mkdir(parents=True, exist_ok=True)
    archive = out / f"{NAME}-{version}.zip"
    root = f"{NAME}-{version}"

    files = []
    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(source)
        if rel.as_posix() in ("build_package.py",) or excluded(rel):
            continue
        files.append((rel, path))

    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel, path in files:
            info = zipfile.ZipInfo(f"{root}/{rel.as_posix()}", date_time=FIXED_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o644 & 0xFFFF) << 16
            info.create_system = 3
            zf.writestr(info, path.read_bytes())

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    sums = out / "SHA256SUMS"
    sums.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")
    (out / f"{archive.name}.sha256").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

    print(f"built {archive}")
    print(f"  {len(files)} files, {archive.stat().st_size / (1024 * 1024):.1f} MiB")
    print(f"  sha256 {digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
