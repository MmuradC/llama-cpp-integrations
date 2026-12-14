"""Remote devices: run commands and read or write files on another machine over SSH."""

from __future__ import annotations

import asyncio
import os
import posixpath
import re
import shlex
import subprocess
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_store import (
    _SYNC_LOCK,
    _chat_devices,
    _store_body,
    _store_meta,
    _sync_read_json,
    _sync_write_json,
)


# ---------- remote devices: run tools on another machine ----------
# A chat's device matters only if tools can reach it. Every device is on the tailnet and reachable over SSH, so the panel offers a small bridge (list, read, write, exec), bounded and confined to per-device roots.
REMOTE_DEVICES_FILE = config.STATE_DIR / "remote-devices.json"


# Only this machine is known out of the box; add the others to
# remote-devices.json, e.g. {"laptop": {"ssh": "laptop", "roots": ["/home/me"]}}.
_REMOTE_DEFAULT = {
    __import__("socket").gethostname(): {"local": True, "roots": [str(Path.home())]},
}


REMOTE_TIMEOUT = 60

# The longest a single remote_exec may run, whatever the caller asks for.
REMOTE_MAX_TIMEOUT = 600


REMOTE_MAX_BYTES = 400_000


def _remote_devices() -> dict:
    data = _sync_read_json(REMOTE_DEVICES_FILE, None)

    if not isinstance(data, dict) or not data:
        _sync_write_json(REMOTE_DEVICES_FILE, _REMOTE_DEFAULT)

        return dict(_REMOTE_DEFAULT)

    return data


def _remote_entry(device: str) -> dict | None:
    entry = _remote_devices().get(device)

    return entry if isinstance(entry, dict) else None


def _remote_roots(entry: dict) -> list[str]:
    roots = entry.get("roots")

    return [str(root) for root in roots] if isinstance(roots, list) else ["/home"]


def _remote_paths(entry: dict):
    """The path rules of that device: this machine's own, or POSIX for an SSH
    device. Normalising a Linux device's /home/me with os.path on a Windows
    server made it \\home\\me, which no longer matched its roots."""
    return os.path if entry.get("local") else posixpath


def _remote_confine(entry: dict, path: str) -> str:
    """Absolute, normalised, and inside this device's roots - or refuse."""
    paths = _remote_paths(entry)

    if not paths.isabs(path):
        raise PermissionError(f"path must be absolute: {path!r}")

    def norm(p: str) -> str:
        return os.path.normcase(paths.normpath(p)) if paths is os.path else paths.normpath(p)

    resolved = paths.normpath(path)
    key = norm(path)
    sep = paths.sep
    roots = [norm(root) for root in _remote_roots(entry)]

    if not any(key == root or key.startswith(root.rstrip(sep) + sep) for root in roots):
        raise PermissionError(f"path is outside {entry.get('name') or 'this device'}'s roots")

    return resolved


def _remote_run(device: str, argv: list[str], timeout: int = REMOTE_TIMEOUT) -> dict:
    """Run argv on that device. Local devices run directly; the rest over SSH."""
    entry = _remote_entry(device)

    if entry is None:
        return {"code": 127, "stdout": "", "stderr": f"unknown device {device!r}"}

    if entry.get("local"):
        command = argv
    else:
        host = str(entry.get("ssh") or device)
        # ssh joins its arguments with spaces for the remote shell, so `ssh host bash -lc "cd /x && ls"` arrives as `bash -lc cd` and the rest is dropped. Quote the whole argv into one string.
        command = [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            host,
            " ".join(shlex.quote(part) for part in argv),
        ]

    try:
        done = subprocess.run(command, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"code": 124, "stdout": "", "stderr": f"timed out after {timeout}s"}

    return {
        "code": done.returncode,
        "stdout": done.stdout.decode("utf-8", "replace")[:REMOTE_MAX_BYTES],
        "stderr": done.stderr.decode("utf-8", "replace")[:4000],
    }


_DEVICE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


# [user@]host. Neither part may start with "-": ssh would read it as an option.
_SSH_HOST_RE = re.compile(r"^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._:-]*$")


async def remote_device_save(request: Request) -> JSONResponse:
    """Add or change a machine reached over SSH: {name, ssh, roots}."""
    try:
        body = await request.json()
        name = str(body.get("name") or "").strip()
        host = str(body.get("ssh") or "").strip() or name
        roots = [str(root).strip() for root in body.get("roots") or [] if str(root).strip()]
    except (ValueError, TypeError, AttributeError):
        return JSONResponse({"error": "expected {name, ssh, roots}"}, status_code=400)

    if not _DEVICE_NAME_RE.match(name):
        return JSONResponse({"error": "name: letters, digits, dot, dash or underscore"}, status_code=400)

    if len(host) > 200 or not _SSH_HOST_RE.match(host):
        return JSONResponse({"error": "SSH host: host or user@host"}, status_code=400)

    if not roots or len(roots) > 10 or any(
        not root.startswith("/") or posixpath.normpath(root).strip("/") == "" for root in roots
    ):
        return JSONResponse({"error": "folders: absolute paths, not the whole disk"}, status_code=400)

    devices = _remote_devices()

    if (devices.get(name) or {}).get("local"):
        return JSONResponse({"error": "that is the server itself"}, status_code=400)

    # an SSH device's folders are paths on that machine, so POSIX rules apply
    # whatever this server runs on
    devices[name] = {"ssh": host, "roots": [posixpath.normpath(root) for root in roots]}
    _sync_write_json(REMOTE_DEVICES_FILE, devices)
    # say at once whether the key works, so a missing one is not found mid-chat
    result = await asyncio.to_thread(_remote_run, name, ["true"], 15)

    return JSONResponse(
        {"name": name, "reachable": result["code"] == 0, "detail": result["stderr"].strip()[-300:]}
    )


async def remote_device_delete(request: Request) -> JSONResponse:
    name = request.path_params["name"]
    devices = _remote_devices()

    if name not in devices:
        return JSONResponse({"error": "unknown device"}, status_code=404)

    if devices[name].get("local"):
        return JSONResponse({"error": "the server itself cannot be removed"}, status_code=400)

    del devices[name]
    _sync_write_json(REMOTE_DEVICES_FILE, devices)

    return JSONResponse({"ok": True})


async def remote_devices_list(request: Request) -> JSONResponse:
    configured = _remote_devices()
    online = set()

    try:
        status = subprocess.run(["tailscale", "status"], capture_output=True, timeout=10)

        for line in status.stdout.decode("utf-8", "replace").splitlines():
            columns = line.split()

            # address, name, owner, os, state ...
            if len(columns) > 1 and "offline" not in columns:
                online.update(columns[:2])
    except Exception:
        pass

    return JSONResponse(
        {
            "devices": [
                {
                    "name": name,
                    "kind": "local" if entry.get("local") else "ssh",
                    "online": bool(entry.get("local"))
                    or name in online
                    or str(entry.get("ssh") or "").split("@")[-1] in online,
                    "ssh": str(entry.get("ssh") or ""),
                    "roots": _remote_roots(entry),
                }
                for name, entry in configured.items()
            ]
        }
    )


async def remote_active(request: Request) -> JSONResponse:
    """The device the chat on screen belongs to (for the MCP tools' default)."""
    with _SYNC_LOCK:
        meta = _store_meta()
        devices = meta.get("devices") or {}
        newest = max(
            devices.values(),
            key=lambda info: float(info.get("last_seen") or 0),
            default=None,
        )
        chat = (newest or {}).get("chat")
        device = _chat_devices().get(chat) if chat else None

    return JSONResponse({"chat": chat, "device": device})


async def remote_list(request: Request) -> JSONResponse:
    device = str(request.query_params.get("device") or "")
    entry = _remote_entry(device)

    if entry is None:
        return JSONResponse({"error": f"unknown device {device!r}"}, status_code=404)

    try:
        path = _remote_confine(entry, str(request.query_params.get("path") or "/"))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=403)

    result = _remote_run(device, ["ls", "-1ap", "--group-directories-first", path])

    if result["code"] != 0:
        return JSONResponse({"error": result["stderr"] or result["stdout"], "entries": []}, status_code=200)

    entries = []
    for line in result["stdout"].splitlines():
        if not line or line in ("./", "../"):
            continue
        is_dir = line.endswith("/")
        name = line.rstrip("/")
        entries.append({"name": name, "dir": is_dir})

    return JSONResponse({"device": device, "entries": entries, "path": path})


async def remote_read(request: Request) -> JSONResponse:
    device = str(request.query_params.get("device") or "")
    entry = _remote_entry(device)

    if entry is None:
        return JSONResponse({"error": f"unknown device {device!r}"}, status_code=404)

    try:
        path = _remote_confine(entry, str(request.query_params.get("path") or ""))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=403)

    result = _remote_run(device, ["cat", path])

    if result["code"] != 0:
        return JSONResponse({"error": result["stderr"]}, status_code=200)

    return JSONResponse({"content": result["stdout"], "device": device, "path": path})


async def remote_write(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device = str(body.get("device") or "")
    entry = _remote_entry(device)

    if entry is None:
        return JSONResponse({"error": f"unknown device {device!r}"}, status_code=404)

    content = str(body.get("content") or "")
    if len(content.encode()) > REMOTE_MAX_BYTES:
        return JSONResponse({"error": f"content larger than {REMOTE_MAX_BYTES} bytes"}, status_code=413)

    try:
        path = _remote_confine(entry, str(body.get("path") or ""))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=403)

    # Write through a temp file next to the target and rename: a half-written
    # file on another machine is not something this API should be able to cause.
    script = (
        "import os,sys,tempfile;"
        f"p={path!r};"
        "d=os.path.dirname(p) or '.';"
        "fd,t=tempfile.mkstemp(dir=d);"
        "os.write(fd,sys.stdin.buffer.read());"
        "os.close(fd);"
        "os.replace(t,p)"
    )
    entry_cmd = ["python3", "-c", script]

    try:
        if entry.get("local"):
            done = subprocess.run(entry_cmd, input=content.encode(), capture_output=True, timeout=REMOTE_TIMEOUT)
        else:
            host = str(entry.get("ssh") or device)
            done = subprocess.run(
                ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, *entry_cmd],
                input=content.encode(),
                capture_output=True,
                timeout=REMOTE_TIMEOUT,
            )
    except subprocess.TimeoutExpired:
        return JSONResponse({"error": "timed out"}, status_code=200)

    if done.returncode != 0:
        return JSONResponse({"error": done.stderr.decode("utf-8", "replace")[:1000]}, status_code=200)

    return JSONResponse({"device": device, "path": path, "written": len(content.encode())})


async def remote_exec(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device = str(body.get("device") or "")
    command = str(body.get("command") or "")
    cwd = body.get("cwd")

    if _remote_entry(device) is None:
        return JSONResponse({"error": f"unknown device {device!r}"}, status_code=404)

    if not command.strip():
        return JSONResponse({"error": "command required"}, status_code=400)

    entry = _remote_entry(device) or {}

    if cwd:
        try:
            cwd = _remote_confine(entry, str(cwd))
        except PermissionError as exc:
            return JSONResponse({"error": str(exc)}, status_code=403)

    # quoted: a root such as "/srv/my projects" must reach cd as one argument
    shell_cmd = f"cd {shlex.quote(cwd)} && {command}" if cwd else command
    try:
        timeout = int(body.get("timeout") or REMOTE_TIMEOUT)
    except (TypeError, ValueError):
        return JSONResponse({"error": "timeout must be a number of seconds"}, status_code=400)

    # bounded: a caller cannot hold the panel's worker for hours
    timeout = max(1, min(timeout, REMOTE_MAX_TIMEOUT))
    result = _remote_run(device, ["bash", "-lc", shell_cmd], timeout=timeout)

    return JSONResponse({"device": device, **result})

