"""Small settings routes: API keys, permission mode, UI config, health, restart."""

from __future__ import annotations

import json
import os
import sys
import threading
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_core import (
    HOST,
    LLAMA_URL,
    PORT,
    PROVIDERS,
    SECRET_FILES,
    _chmod_600,
)
from panel_store import (
    _sync_read_json,
)


async def secrets_status(request: Request) -> JSONResponse:
    """Whether each known key is set - never the value itself.

    The four wired providers by default. The nine catalog providers have keys in
    the same directory and are reported by /api/providers instead: including
    them here would turn the panel's "4 of 4 keys" row into a permanent "4 of
    13" for keys this chat cannot reach anyway. ?all=1 returns every key this
    backend knows, which is what the key editor on a catalog provider's page
    reads."""
    names = SECRET_FILES
    if request.query_params.get("all") not in ("1", "true", "yes"):
        names = {n: p for n, p in SECRET_FILES.items() if PROVIDERS.get(n, {}).get("group") == "core"}
    return JSONResponse({name: path.exists() and path.stat().st_size > 0 for name, path in names.items()})


async def secrets_save(request: Request) -> JSONResponse:
    name = request.path_params.get("name", "")
    path = SECRET_FILES.get(name)
    if path is None:
        return JSONResponse({"error": f"unknown secret {name!r}"}, status_code=404)

    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    value = str(body.get("value", "")).strip()
    if not value:
        return JSONResponse({"error": "value is empty"}, status_code=400)

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value, encoding="utf-8")
        _chmod_600(path)
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)

    return JSONResponse({"saved": True})


# Last-used permission mode of the tool-approval gate: {"mode": "manual"|"accept-edits"|"auto"}, so the UI restores the combobox on reload. Fixed path like the *_pinned_files above; the endpoint takes only mode strings.
PERMISSION_MODE_FILE = config.STATE_DIR / "panel-permission-mode.json"


PERMISSION_MODES = ("manual", "accept-edits", "auto")


# The mode of the chat on screen, mirrored for the files MCP server, which cannot know about conversations. Kept in its own file on purpose.
# It used to share panel-permission-mode.json with the global choice, and opening a Plan chat overwrote the global default with "plan". The mirror is a side effect of the active chat, not a preference.
ACTIVE_PERMISSION_MODE_FILE = config.STATE_DIR / "panel-active-permission-mode.json"


def _read_mode_file(path: Path) -> str | None:
    if not path.exists():
        return None
    try:
        mode = json.loads(path.read_text(encoding="utf-8")).get("mode")
    except Exception:
        return None
    # Plan mode was removed; a file still saying "plan" asks every time, like "manual".
    if mode == "plan":
        return "manual"
    return mode if mode in PERMISSION_MODES else None


def _read_permission_mode() -> str | None:
    return _read_mode_file(PERMISSION_MODE_FILE)


async def _save_mode(request: Request, path: Path) -> JSONResponse:
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    mode = body.get("mode")
    if mode not in PERMISSION_MODES:
        return JSONResponse({"error": f"unknown mode {mode!r}"}, status_code=400)

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"mode": mode}) + "\n", encoding="utf-8")
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)

    return JSONResponse({"saved": True, "mode": mode})


async def permission_mode_get(request: Request) -> JSONResponse:
    mode = _read_permission_mode()
    # 200 even when unset - "no preference" is not an error; the UI keeps its
    # own default (Accept Edits).
    return JSONResponse({"mode": mode})


async def permission_mode_save(request: Request) -> JSONResponse:
    return await _save_mode(request, PERMISSION_MODE_FILE)


async def permission_mode_active_get(request: Request) -> JSONResponse:
    """The active chat's mode - what the files MCP server gates on."""
    return JSONResponse({"mode": _read_mode_file(ACTIVE_PERMISSION_MODE_FILE)})


async def permission_mode_active_save(request: Request) -> JSONResponse:
    return await _save_mode(request, ACTIVE_PERMISSION_MODE_FILE)


UI_CONFIG_FILE = Path(
    os.environ.get("LLAMA_ARG_UI_CONFIG_FILE", str(config.SECRETS_DIR / "ui-config.json"))
)


async def ui_config(request: Request) -> JSONResponse:
    """The panel's own copy of the UI settings (chiefly the MCP server list).

    llama-server caches ui_settings at startup, so /props keeps answering with
    the list as it was when the process booted - a server added afterwards never
    reached the browser's merge (obsidian, 2026-11-14). This reads the file the
    server itself reads.
    """
    data = _sync_read_json(UI_CONFIG_FILE, {})

    return JSONResponse(
        {
            "mcpServers": data.get("mcpServers") or [],
            "path": str(UI_CONFIG_FILE),
        }
    )


async def panel_restart(request: Request) -> JSONResponse:
    """Restart the panel without sudo.

    The unit runs as this user with Restart=always, so exiting IS the restart:
    systemd brings it back in a few seconds. This exists so a deploy never needs
    `ssh -t myserver 'sudo systemctl restart llama-panel'` from another machine.
    """
    threading.Timer(0.4, lambda: os._exit(1)).start()

    return JSONResponse({"ok": True, "restarting": True})


async def catch_all(request: Request) -> JSONResponse:
    """Last-resort fallback for any other path the router's per-model proxy
    might probe on a pinned OpenRouter "model" (health checks, /slots, etc.)
    that this backend does not explicitly implement - same reasoning as
    router_props above: always answer with a real, small 200 JSON body,
    never the framework's default 404."""
    return JSONResponse({})


async def health(request: Request) -> JSONResponse:
    """What this installation is and what it can do.

    Read-only and dependency-free, so verify.py and a human can tell a
    configured install from a broken one without exercising a provider."""
    return JSONResponse(
        {
            "ok": True,
            "version": config.PANEL_VERSION,
            "python": sys.version.split()[0],
            "panel_origin": f"http://{HOST}:{PORT}",
            "llama_server": LLAMA_URL,
            "capabilities": config.capabilities(),
        }
    )

