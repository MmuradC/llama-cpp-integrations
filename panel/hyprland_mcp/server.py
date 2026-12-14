#!/usr/bin/env python3
"""
Hyprland MCP tools: drive `hyprctl` on the machine a chat belongs to.

Hyprland only exists on the desktop (desktop), so every call goes through the
panel's /api/remote bridge exactly like the remote_* tools do. The default
device is the chat's device (/api/remote/active); a caller may name another.
"""
import json
import os
import shlex

import httpx
from mcp.server.fastmcp import FastMCP

# the panel's default port is 9010 (PANEL_PORT); LLAMA_PANEL_URL overrides the whole address
PANEL = os.environ.get("LLAMA_PANEL_URL") or f"http://127.0.0.1:{os.environ.get('PANEL_PORT') or 9010}"
TIMEOUT = float(os.environ.get("HYPR_MCP_TIMEOUT", "30"))

mcp = FastMCP("hyprland")


def _client() -> httpx.Client:
    return httpx.Client(base_url=PANEL, timeout=TIMEOUT)


def _active_device() -> str | None:
    try:
        with _client() as client:
            return client.get("/api/remote/active").json().get("device")
    except Exception:
        return None


def _resolve(device: str | None) -> str:
    chosen = (device or "").strip() or _active_device()

    if not chosen:
        raise RuntimeError(
            "No device given and this chat has none set - pick the desktop with "
            "the 'Set the device' chip in the composer."
        )

    return chosen


def _hyprctl(device: str | None, args: list[str]) -> str:
    """Run `hyprctl <args>` on the device and return stdout."""
    target = _resolve(device)
    # hyprctl needs the compositor's instance signature, which only exists inside
    # the graphical session's environment - absent over SSH. Discover it instead.
    command = (
        'HYPR=$(ls -1 /run/user/$(id -u)/hypr 2>/dev/null | head -n1); '
        'export XDG_RUNTIME_DIR=/run/user/$(id -u) HYPRLAND_INSTANCE_SIGNATURE=$HYPR; '
        'hyprctl ' + " ".join(shlex.quote(part) for part in args)
    )

    with _client() as client:
        response = client.post(
            "/api/remote/exec", json={"device": target, "command": command, "cwd": None}
        )

    if response.status_code != 200:
        raise RuntimeError(f"panel refused the request: {response.status_code} {response.text[:200]}")

    payload = response.json()

    if payload.get("code") not in (0, None):
        raise RuntimeError(
            f"hyprctl exited {payload.get('code')} on {target}: "
            f"{(payload.get('stderr') or '').strip()[:400]}"
        )

    return (payload.get("stdout") or "").strip()


def _json(device: str | None, args: list[str]):
    raw = _hyprctl(device, args)

    return json.loads(raw) if raw else None


@mcp.tool()
def hypr_version(device: str | None = None) -> str:
    """Hyprland version and build flags of the desktop."""
    return _hyprctl(device, ["version"])


@mcp.tool()
def hypr_monitors(device: str | None = None) -> str:
    """Monitors with resolution, scale, refresh rate, workspace and focus state."""
    return json.dumps(_json(device, ["monitors", "-j"]), ensure_ascii=False)


@mcp.tool()
def hypr_workspaces(device: str | None = None) -> str:
    """Workspaces with their monitor, window count and idle state."""
    return json.dumps(_json(device, ["workspaces", "-j"]), ensure_ascii=False)


@mcp.tool()
def hypr_clients(device: str | None = None) -> str:
    """Open windows with class, title, workspace, position and size."""
    return json.dumps(_json(device, ["clients", "-j"]), ensure_ascii=False)


@mcp.tool()
def hypr_activewindow(device: str | None = None) -> str:
    """The focused window (class, title, workspace, pid)."""
    return json.dumps(_json(device, ["activewindow", "-j"]), ensure_ascii=False)


@mcp.tool()
def hypr_devices(device: str | None = None) -> str:
    """Keyboards, mice and tablets known to Hyprland."""
    return json.dumps(_json(device, ["devices", "-j"]), ensure_ascii=False)


@mcp.tool()
def hypr_dispatch(dispatcher: str, args: str = "", device: str | None = None) -> str:
    """Run a Hyprland dispatcher, e.g. workspace 2, focuswindow class:kitty, killactive, exec firefox.

    `args` is passed verbatim after the dispatcher, so quote it the way hyprctl expects.
    """
    argv = ["dispatch", dispatcher] + (shlex.split(args) if args.strip() else [])

    return _hyprctl(device, argv) or "ok"


@mcp.tool()
def hypr_keyword(keyword: str, value: str, device: str | None = None) -> str:
    """Set a Hyprland config keyword at runtime, e.g. general:gaps_in 5."""
    return _hyprctl(device, ["keyword", keyword, value]) or "ok"


@mcp.tool()
def hypr_reload(device: str | None = None) -> str:
    """Reload the Hyprland configuration."""
    return _hyprctl(device, ["reload"]) or "ok"


if __name__ == "__main__":
    mcp.run()
