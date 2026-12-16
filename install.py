#!/usr/bin/env python3
"""Install the llama.cpp integrations panel into an existing checkout.

    python install.py /path/to/llama.cpp
    python install.py /path/to/llama.cpp --check
    python install.py /path/to/llama.cpp --setup-backend
    python install.py /path/to/llama.cpp --force

The installer is deliberately dependency-free (Python standard library only)
and does not need git, bash, Node or a compiler. It writes files that it can
account for, refuses to overwrite a checkout it does not recognise, and keeps
a backup of everything it replaces.

What it installs:

  panel/frontend   the right-bar panel sources (compiled by ui/apps/chat)
  panel/backend    the portable panel backend
  (overlay)        the small set of in-tree UI/C++ files the panel needs
  ui/apps/chat/dist    the prebuilt UI bundle, if present in this package

The pinned llama.cpp commit is verified through per-file SHA-256 hashes rather
than a tag: those hashes are what must match for the prebuilt bundle and the
C++ hooks to be correct. Use --force only for a tree you have modified on
purpose; it always backs up first.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parent
OVERLAY_DIR = PACKAGE_ROOT / "overlay"
PANEL_SRC = PACKAGE_ROOT / "panel"
UI_DIST_SRC = PACKAGE_ROOT / "ui-dist"
STATE_NAME = ".install-state.json"
BACKUP_DIR_NAME = ".install-backup"

# Copied verbatim, never relevant to an install.
IGNORE = shutil.ignore_patterns(
    "__pycache__", "*.pyc", ".venv", "node_modules", ".DS_Store",
    "*.bak", "*.bak-*", "*.broken.*",
)


class Conflict(Exception):
    pass


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def normalized_bytes(data: bytes) -> bytes:
    """Hash without line-ending noise.

    A Windows checkout with core.autocrlf=true stores CRLF in the working
    tree while the package payloads are LF. Both describe the same source, so
    hashes compare on LF only; writes still preserve the tree's own style.
    """
    return data.replace(b"\r\n", b"\n")


def file_sha256(path: Path) -> str:
    try:
        return sha256_bytes(normalized_bytes(path.read_bytes()))
    except OSError:
        return ""


def target_style(target: Path) -> bytes:
    """b'\\r\\n' when the existing file uses CRLF, else b'\\n'."""
    try:
        head = target.read_bytes()[:65536]
    except OSError:
        return b"\n"
    return b"\r\n" if b"\r\n" in head else b"\n"


def with_style(payload: bytes, style: bytes) -> bytes:
    if style == b"\r\n":
        return payload.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
    return payload


def safe_target(root: Path, relative: str) -> Path:
    rel = Path(relative)
    if rel.is_absolute() or any(part in ("..", "") for part in rel.parts):
        raise Conflict(f"manifest path is not a safe relative path: {relative!r}")
    target = (root / rel).resolve()
    try:
        target.relative_to(root.resolve())
    except ValueError:
        raise Conflict(f"manifest path escapes the checkout: {relative!r}")
    return target


def load_manifest() -> dict:
    path = OVERLAY_DIR / "manifest.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        raise SystemExit(f"package is incomplete: {path} is missing")
    entries = data.get("files")
    if not isinstance(entries, list):
        raise SystemExit("overlay/manifest.json has no files list")
    return data


def load_previous_state(root: Path) -> dict | None:
    """The state an earlier install of this package left in the tree, if any."""
    path = root / "panel" / STATE_NAME
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return state if isinstance(state, dict) and state.get("package") == "llama-cpp-integrations" else None


def classify(root: Path, entries: list[dict], previous: dict | None = None) -> tuple[list[dict], list[str]]:
    """Return (actions, conflicts). Each action says what to do and why.

    A file that still holds exactly what an earlier install of this package wrote
    is an upgrade, not a conflict: it is replaced and its original backup is kept.
    """
    actions: list[dict] = []
    conflicts: list[str] = []
    earlier = {r.get("target"): r for r in (previous or {}).get("files", []) if isinstance(r, dict)}

    for entry in entries:
        target = safe_target(root, entry["target"])
        payload_path = OVERLAY_DIR / "files" / entry["target"]
        if not payload_path.is_file():
            conflicts.append(f"package is missing payload {entry['target']}")
            continue
        payload = payload_path.read_bytes()
        result_hash = sha256_bytes(normalized_bytes(payload)) if entry.get("text", True) else sha256_bytes(payload)
        if entry.get("result_sha256") and entry["result_sha256"] != result_hash:
            conflicts.append(f"payload hash mismatch for {entry['target']} (package corrupted)")
            continue

        conflict = None
        if target.exists():
            current = file_sha256(target) if entry.get("text", True) else sha256_bytes(target.read_bytes())
            if current == result_hash:
                actions.append({"entry": entry, "target": target, "action": "skip",
                                "payload": payload, "result_sha256": result_hash})
                continue
            expected_base = entry.get("base_sha256")
            ours = earlier.get(entry["target"], {}).get("result_sha256") == current
            if ours:
                action = "upgrade"
            elif entry.get("mode") == "add":
                conflict = f"{entry['target']} already exists and is not from this package"
            elif not (expected_base and current == expected_base):
                conflict = (
                    f"{entry['target']} does not match the pinned llama.cpp base "
                    f"(expected {str(expected_base)[:12]}..., found {current[:12]}...)"
                )
            if not ours:
                action = "replace"
        else:
            if entry.get("mode") == "replace":
                conflict = f"{entry['target']} is missing; this does not look like the pinned checkout"
            action = "add"

        if conflict:
            conflicts.append(conflict)
        actions.append({"entry": entry, "target": target, "action": action,
                        "payload": payload, "result_sha256": result_hash,
                        "conflict": conflict})

    return actions, conflicts


def backup_file(root: Path, path: Path, backup_root: Path) -> Path:
    # keep the target's relative path inside the backup root, so two files
    # with the same basename cannot collide
    backup = backup_root / "files" / path.relative_to(root)
    backup.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, backup)
    return backup


def install_panel(root: Path, force: bool, state: dict, previous: dict | None = None) -> None:
    dest = root / "panel"
    src = PANEL_SRC
    if not src.is_dir():
        raise Conflict("package is incomplete: panel/ is missing")

    if dest.exists() and previous is not None:
        # our own earlier install: update it in place (the venv, the state file and
        # the backups live inside it) and keep what it recorded about the original
        shutil.copytree(src, dest, dirs_exist_ok=True, ignore=IGNORE)
        state["panel_existed"] = bool(previous.get("panel_existed"))
        if previous.get("panel_backup"):
            state["panel_backup"] = previous["panel_backup"]
        state["panel_copied"] = "updated"
        return

    if dest.exists():
        same = (dest / "backend" / "server.py").is_file() and (
            file_sha256(dest / "backend" / "server.py")
            == file_sha256(src / "backend" / "server.py")
        )
        if same:
            # Repair a partially copied panel without destroying the state
            # file that lives inside it.
            shutil.copytree(src, dest, dirs_exist_ok=True, ignore=IGNORE)
            state["panel_copied"] = "updated"
            return
        if not force:
            raise Conflict(
                "panel/ already exists in the checkout and was not installed by "
                "this package; rerun with --force to replace it (a backup is kept)"
            )
        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = root / f"panel.integrations-backup-{stamp}"
        dest.rename(backup)
        state["panel_existed"] = True
        state["panel_backup"] = backup.name
    shutil.copytree(src, dest, ignore=IGNORE)
    state.setdefault("panel_existed", False)
    state["panel_copied"] = "installed"


def remove_dropped_files(root: Path, manifest: dict, previous: dict | None) -> set[str]:
    """Delete files an earlier release of this package installed and this one no longer
    ships (the manifest's "removed" list, paths relative to the checkout). Only on an
    upgrade of our own install: a first install never touches such a path."""
    gone: set[str] = set()

    if previous is None:
        return gone

    for rel in manifest.get("removed", []):
        target = (root / rel).resolve()
        gone.add(rel)

        if root.resolve() in target.parents and target.is_file():
            target.unlink()
            print(f"  removed {rel} (no longer part of the package)")
            try:
                target.parent.rmdir()  # an emptied route folder
            except OSError:
                pass

    return gone


def install_ui_dist(root: Path, state: dict, force: bool, stamp: str) -> None:
    src = UI_DIST_SRC
    if not src.is_dir() or not (src / "index.html").is_file():
        state["ui_dist"] = {"installed": False, "reason": "package has no ui-dist/"}
        return

    dest = root / "ui" / "apps" / "chat" / "dist"
    state["ui_dist"] = {"installed": True}
    if dest.exists():
        if (dest / ".integrations-dist").is_file():
            shutil.rmtree(dest)  # our own earlier install
        else:
            if not force:
                raise Conflict(
                    "ui/apps/chat/dist already contains a different UI bundle; "
                    "rerun with --force to replace it (a backup is kept)"
                )
            backup = root / "ui" / "apps" / "chat" / f"dist.integrations-backup-{stamp}"
            dest.rename(backup)
            state["ui_dist"]["backup"] = str(backup.relative_to(root))
    shutil.copytree(src, dest, ignore=IGNORE)
    (dest / ".integrations-dist").write_text(
        json.dumps({"package": "llama-cpp-integrations", "version": state["version"]}) + "\n",
        encoding="utf-8",
    )
    state.setdefault("ui_dist", {"installed": True})


def setup_backend(root: Path) -> int:
    backend = root / "panel" / "backend"
    req = backend / "requirements.txt"
    if not req.is_file():
        print("! backend/requirements.txt is missing", file=sys.stderr)
        return 1
    venv = backend / ".venv"
    if not venv.exists():
        print(f"-> creating venv at {venv}")
        rc = subprocess.call([sys.executable, "-m", "venv", str(venv)])
        if rc != 0:
            print(
                "! could not create the virtual environment.\n"
                "  On Debian/Ubuntu this usually means the python3-venv package is\n"
                "  missing (e.g. sudo apt install python3.13-venv). Install it and\n"
                "  re-run: python install.py <tree> --setup-backend",
                file=sys.stderr,
            )
            return rc
    python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file():
        print(f"! venv python not found at {python}", file=sys.stderr)
        return 1
    pip_ok = subprocess.call(
        [str(python), "-m", "pip", "--version"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) == 0
    if not pip_ok:
        print(
            f"! {venv} exists but has no pip (it was probably created without\n"
            "  ensurepip). Install the platform's venv package, then remove that\n"
            "  directory and re-run install.py <tree> --setup-backend.",
            file=sys.stderr,
        )
        return 1
    print("-> installing backend dependencies (this downloads wheels once)")
    rc = subprocess.call([str(python), "-m", "pip", "install", "-q", "-r", str(req)])
    if rc != 0:
        print(
            "! pip could not install panel/backend/requirements.txt.\n"
            "  Check network access and the Python version (3.10+), then re-run\n"
            "  install.py <tree> --setup-backend.",
            file=sys.stderr,
        )
    return rc


def panel_config_file() -> Path:
    """Where panel/backend/config.py reads its optional config.json."""
    explicit = os.environ.get("PANEL_CONFIG_DIR")
    if explicit:
        return Path(explicit) / "config.json"
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return base / "llama-panel" / "config.json"


def write_listen_config(address: str | None, origins: list[str], port: int | None = None) -> Path:
    """Write the panel's network settings to config.json, keeping its other keys.

    `address` lets the panel answer other machines: bind to it and allow the
    browser origins that will open the UI. `port` sets the panel's own port.
    Either may be None to leave that part of the file as it is."""
    path = panel_config_file()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            data = {}
    except Exception:
        data = {}
    if address is not None:
        if not origins and address not in ("0.0.0.0", "::"):
            origins = [f"http://{address}:8080"]
        data["panel_host"] = address
        keep = ["http://127.0.0.1:8080", "http://localhost:8080"]
        data["allow_origins"] = keep + [o.rstrip("/") for o in origins if o.rstrip("/") not in keep]
    if port is not None:
        data["panel_port"] = port
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def build_ui(root: Path) -> int:
    ui = root / "ui" / "apps" / "chat"
    npm = shutil.which("npm")
    if not npm:
        print("! npm was not found on PATH; cannot --build-ui", file=sys.stderr)
        return 1
    print(f"-> npm ci in {ui}")
    rc = subprocess.call([npm, "ci"], cwd=ui)
    if rc != 0:
        return rc
    print("-> npm run build")
    return subprocess.call([npm, "run", "build"], cwd=ui)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Install the integrations panel into a llama.cpp checkout")
    parser.add_argument("tree", type=Path, help="path to the llama.cpp checkout")
    parser.add_argument("--check", action="store_true", help="report what would change, write nothing")
    parser.add_argument("--force", action="store_true", help="back up and replace conflicting files")
    parser.add_argument("--no-ui-dist", action="store_true", help="do not install the prebuilt UI bundle")
    parser.add_argument("--setup-backend", action="store_true", help="create panel/backend/.venv and install requirements")
    parser.add_argument("--build-ui", action="store_true", help="run npm ci && npm run build instead of using ui-dist")
    parser.add_argument("--panel-port", type=int, default=9010,
                        help="port the panel backend will listen on (the prebuilt UI expects 9010)")
    parser.add_argument("--listen", metavar="ADDRESS",
                        help="let other machines reach the panel: bind it to ADDRESS (this machine's LAN or "
                             "Tailscale IP, or 0.0.0.0 for every interface) and allow http://ADDRESS:8080")
    parser.add_argument("--origin", action="append", default=[], metavar="URL",
                        help="extra browser origin allowed to call the panel (repeatable; needed with 0.0.0.0)")
    args = parser.parse_args(argv)

    root = args.tree.expanduser().resolve()
    if not root.is_dir():
        print(f"! not a directory: {root}", file=sys.stderr)
        return 2
    for probe in ("ui/apps/chat/src/app.css", "tools/server/server-models.cpp"):
        if not (root / probe).is_file():
            print(f"! {root} does not look like a llama.cpp checkout ({probe} missing)", file=sys.stderr)
            return 2

    manifest = load_manifest()
    version = manifest.get("package_version", "0.0.0")
    base_commit = manifest.get("base", {}).get("commit", "")

    if args.panel_port != 9010:
        print("! note: the prebuilt UI bundle dials port 9010; --panel-port sets the backend's "
              "port in config.json only. Rebuild the UI with --build-ui to use another port, "
              f"and start llama-server with LLAMA_PANEL_PORT={args.panel_port}.", file=sys.stderr)

    previous = load_previous_state(root)
    actions, conflicts = classify(root, manifest["files"], previous)
    for action in actions:
        entry = action["entry"]
        if action["action"] != "skip":
            print(f"  {action['action']:7s} {entry['target']}")
    print(f"  {sum(1 for a in actions if a['action'] == 'skip'):7d} unchanged")
    # the plan goes to stdout and problems to stderr: flush, so a refusal prints
    # below the plan instead of above it
    sys.stdout.flush()

    # A stale copied panel is not a conflict, but a whole-panel replacement is
    # a decision the caller should see before anything is written.
    panel = root / "panel"
    panel_conflict = panel.exists() and previous is None and not (
        (panel / "backend" / "server.py").is_file()
        and file_sha256(panel / "backend" / "server.py")
        == file_sha256(PANEL_SRC / "backend" / "server.py")
    )
    dist = root / "ui" / "apps" / "chat" / "dist"
    ui_dist_conflict = (
        not args.no_ui_dist
        and not args.build_ui
        and dist.exists()
        and not (dist / ".integrations-dist").is_file()
    )

    advisory = ""
    try:
        head = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "HEAD"],
            capture_output=True, text=True, timeout=10,
        ).stdout.strip()
        if base_commit and head and not head.startswith(base_commit[:12]):
            advisory = f"checkout HEAD is {head[:12]}, package is pinned to {base_commit[:12]}"
    except Exception:
        pass

    if args.check:
        if advisory:
            print(f"! {advisory}")
        for conflict in conflicts:
            print(f"! {conflict}", file=sys.stderr)
        if panel_conflict:
            print("! panel/ exists and differs (rerun with --force to replace)", file=sys.stderr)
        if ui_dist_conflict:
            print("! ui/apps/chat/dist exists and is not from this package "
                  "(rerun with --force, or pass --no-ui-dist)", file=sys.stderr)
        ok = not conflicts and not panel_conflict and not ui_dist_conflict
        print("check: " + ("ok" if ok else "would not install cleanly"))
        return 0 if ok else 1

    if conflicts:
        if not args.force:
            for conflict in conflicts:
                print(f"! {conflict}", file=sys.stderr)
            print("\nNothing was written. Use --force to back up and replace, "
                  "or install into a clean checkout at the pinned commit.", file=sys.stderr)
            return 1
        for conflict in conflicts:
            print(f"! forced: {conflict}")

    if advisory:
        print(f"! {advisory} (continuing; every file is hash-checked)")

    if panel_conflict and not args.force:
        print("! panel/ already exists and differs; rerun with --force to replace it", file=sys.stderr)
        return 1
    if ui_dist_conflict and not args.force:
        print("! ui/apps/chat/dist already exists and is not from this package; rerun with "
              "--force (a backup is kept) or pass --no-ui-dist", file=sys.stderr)
        return 1

    stamp = time.strftime("%Y%m%d-%H%M%S")
    state = {
        "package": "llama-cpp-integrations",
        "version": version,
        "base_commit": base_commit,
        "installed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "panel_dir": "panel",
        "files": [],
        "force": bool(args.force),
    }

    install_panel(root, args.force, state, previous)
    dropped = remove_dropped_files(root, manifest, previous)
    shipped = {entry["target"] for entry in manifest["files"]}

    def still_ours(record: dict) -> bool:
        # A file this release no longer ships that is not what the earlier install wrote
        # any more (a new base put its own version there) is not recorded: uninstalling
        # would otherwise try to restore a backup of the OLD base over it.
        if record.get("target") in shipped:
            return True

        try:
            return file_sha256(safe_target(root, record["target"])) == record.get("result_sha256")
        except Exception:
            return False

    earlier = {
        r.get("target"): r
        for r in (previous or {}).get("files", [])
        if isinstance(r, dict) and r.get("target") not in dropped and still_ours(r)
    }
    state_path = root / "panel" / STATE_NAME

    def save_state() -> None:
        # Files an earlier version installed that this run did not record stay recorded, so uninstall still restores or removes them.
        recorded = {r["target"] for r in state["files"]}
        for target_name, record in earlier.items():
            if target_name and target_name not in recorded:
                state["files"].append(record)
        state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        try:
            state_path.chmod(0o600)
        except OSError:
            pass

    try:
        written = install_files(root, actions, state, earlier, root / "panel" / BACKUP_DIR_NAME / stamp)
        if not args.no_ui_dist and not args.build_ui:
            install_ui_dist(root, state, args.force, stamp)
            earlier_dist = (previous or {}).get("ui_dist") or {}
            if earlier_dist.get("backup") and not state["ui_dist"].get("backup"):
                state["ui_dist"]["backup"] = earlier_dist["backup"]
    finally:
        # written even when a write fails half way (a full disk, a locked file):
        # without it uninstall could not find the backups of what was replaced
        save_state()

    print(f"\nInstalled {written} file(s) into {root}")

    if args.build_ui:
        rc = build_ui(root)
        if rc != 0:
            print("! npm build failed; fix it or use the package's prebuilt ui-dist", file=sys.stderr)
            return rc

    if args.setup_backend:
        rc = setup_backend(root)
        if rc != 0:
            print("! backend dependency setup failed", file=sys.stderr)
            return rc

    if args.listen or args.panel_port != 9010:
        cfg = write_listen_config(args.listen, args.origin,
                                  args.panel_port if args.panel_port != 9010 else None)
        where = f"{args.listen or 'its configured address'}:{args.panel_port}"
        print(f"-> panel will listen on {where} (written to {cfg})")
        if args.listen in ("0.0.0.0", "::") and not args.origin:
            print("! 0.0.0.0 opens the panel to every network this machine is on; add "
                  "--origin http://<address>:8080 for the address you browse to.", file=sys.stderr)

    print_next_steps(root, bool(args.setup_backend), args.build_ui)
    return 0


def install_files(root: Path, actions: list[dict], state: dict, earlier: dict, backup_root: Path) -> int:
    """Write every planned overlay file, recording each one in state as it lands."""
    written = 0
    for action in actions:
        entry = action["entry"]
        target = action["target"]
        before = earlier.get(entry["target"])
        if action["action"] == "skip":
            # keep what the first install recorded: uninstall restores from that backup
            state["files"].append({
                "target": entry["target"],
                "action": (before or {}).get("action", "unchanged"),
                "result_sha256": action["result_sha256"],
                "backup": (before or {}).get("backup", ""),
            })
            continue
        backup = ""
        if action["action"] == "upgrade" and before is not None:
            backup = before.get("backup", "")
        elif target.exists():
            backup = str(backup_file(root, target, backup_root).relative_to(root))
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = action["payload"]
        if entry.get("text", True):
            payload = with_style(payload, target_style(target))
        target.write_bytes(payload)
        written += 1
        state["files"].append({
            "target": entry["target"], "action": action["action"],
            "result_sha256": action["result_sha256"], "backup": backup,
        })
    return written


def print_next_steps(root: Path, backend_ready: bool, built: bool) -> None:
    print(
        "\nNext steps:\n"
        f"  1. Configure the panel backend (optional): {root / 'panel' / 'backend' / 'config.py'}\n"
        "     reads $PANEL_CONFIG_DIR/config.json and the env vars in docs/configuration.md.\n"
        f"  2. Build llama-server so the embedded UI and the C++ hooks are picked up\n"
        "     (cmake embeds ui/apps/chat/dist, which this installer put there):\n"
        f"       cmake -S {root} -B {root / 'build'}\n"
        f"       cmake --build {root / 'build'} --target llama-server -j\n"
        "  3. Start the panel backend:\n"
        f"       {root / 'panel' / 'backend' / '.venv' / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')} "
        f"{root / 'panel' / 'backend' / 'server.py'}\n"
        "  4. Open the UI at http://127.0.0.1:8080 (llama-server) with the panel on :9010.\n"
        + ("\n  A backup of everything replaced lives under panel/.install-backup/.\n"
           "  Remove this installation with: python uninstall.py " + str(root) + "\n")
    )


if __name__ == "__main__":
    # Windows prints raise on paths the console code page lacks (piped output is cp1252), after the work was done. Print such characters as escapes.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")
    try:
        raise SystemExit(main(sys.argv[1:]))
    except Conflict as exc:
        print(f"! {exc}", file=sys.stderr)
        raise SystemExit(1)
