#!/usr/bin/env python3
"""
Remote-device MCP tools: let the model work on the machine a chat belongs to.

Every device on the tailnet is reachable (locally or over SSH) through the
panel's /api/remote bridge, which confines paths to per-device roots. These
tools are the model's way in: without them "this chat is on desktop" is only a
label, and the working directory it was told about does not exist here.

The default device is whatever the chat on screen is set to, resolved through
/api/remote/active - so the model does not have to repeat it, but may name a
different device explicitly.
"""
import os
import sys

import httpx
from mcp.server.fastmcp import FastMCP

# the panel's default port is 9010 (PANEL_PORT); LLAMA_PANEL_URL overrides the whole address
PANEL = os.environ.get("LLAMA_PANEL_URL") or f"http://127.0.0.1:{os.environ.get('PANEL_PORT') or 9010}"
TIMEOUT = float(os.environ.get("REMOTE_MCP_TIMEOUT", "90"))

mcp = FastMCP("remote")


def _client() -> httpx.Client:
    return httpx.Client(base_url=PANEL, timeout=TIMEOUT)


def _active_device() -> str | None:
    try:
        with _client() as client:
            data = client.get("/api/remote/active").json()

        return data.get("device")
    except Exception:
        return None


def _resolve(device: str | None) -> str:
    chosen = (device or "").strip() or _active_device()

    if not chosen:
        raise RuntimeError(
            "No device given and this chat has none set - pick one with the "
            "'Set the device' chip in the composer."
        )

    return chosen


@mcp.tool()
def remote_devices() -> str:
    """List the machines these tools can reach, with their allowed roots."""
    with _client() as client:
        data = client.get("/api/remote/devices").json()

    lines = [
        f"- {item['name']} ({item['kind']}, {'online' if item['online'] else 'offline'}), roots: {', '.join(item['roots'])}"
        for item in data.get("devices", [])
    ]

    return "Remote devices:\n" + "\n".join(lines)


@mcp.tool()
def remote_list(path: str = "/", device: str | None = None) -> str:
    """List a directory on the chat's device (default) or another device."""
    target = _resolve(device)

    with _client() as client:
        response = client.get("/api/remote/list", params={"device": target, "path": path})
        data = response.json()

    if data.get("error"):
        return f"ERROR ({target}:{path}): {data['error']}"

    entries = data.get("entries", [])
    listing = "\n".join(
        f"{'d' if entry['dir'] else '-'} {entry['name']}" for entry in entries[:400]
    )

    return f"{target}:{data.get('path')}\n{listing or '(empty)'}"


@mcp.tool()
def remote_read(path: str, device: str | None = None) -> str:
    """Read a file from the chat's device (default) or another device."""
    target = _resolve(device)

    with _client() as client:
        data = client.get("/api/remote/read", params={"device": target, "path": path}).json()

    if data.get("error"):
        return f"ERROR ({target}:{path}): {data['error']}"

    return data.get("content", "")


@mcp.tool()
def remote_write(path: str, content: str, device: str | None = None) -> str:
    """Write a file on the chat's device (default) or another device.

    Written atomically (temp file + rename) through the panel bridge, which
    confines the path to that device's roots.
    """
    target = _resolve(device)

    with _client() as client:
        data = client.post(
            "/api/remote/write",
            json={"content": content, "device": target, "path": path},
        ).json()

    if data.get("error"):
        return f"ERROR ({target}:{path}): {data['error']}"

    return f"wrote {data.get('written')} bytes to {target}:{data.get('path')}"


@mcp.tool()
def remote_exec(command: str, cwd: str | None = None, device: str | None = None, timeout: int = 60) -> str:
    """Run a shell command on the chat's device (default) or another device.

    The chat's working directory is used when cwd is omitted and the chat has
    one, which is what makes the "working directory" in the UI mean something.
    """
    target = _resolve(device)

    with _client() as client:
        payload = {"command": command, "device": target, "timeout": timeout}
        if cwd:
            payload["cwd"] = cwd
        data = client.post("/api/remote/exec", json=payload).json()

    if data.get("error"):
        return f"ERROR ({target}): {data['error']}"

    parts = [f"$ {command}", f"(on {target}, exit {data.get('code')})"]
    if data.get("stdout"):
        parts.append(data["stdout"].rstrip())
    if data.get("stderr"):
        parts.append("stderr:\n" + data["stderr"].rstrip())

    return "\n".join(parts)


if __name__ == "__main__":
    mcp.run()
