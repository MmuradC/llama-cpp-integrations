"""Dashboard data: MCP server checks, GPU and llama-server status, sd-server power control."""

from __future__ import annotations

import asyncio
import os
import time
import httpx
from mcp import ClientSession
from mcp.client.sse import sse_client
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_core import (
    BRIDGE_URL,
    LLAMA_URL,
    SD_URL,
    SERVER_NAMES,
)


# The right bar polls /api/dashboard every 4 s (POLL_MS) but a full MCP handshake per server per poll meant up to 9 connect/teardown cycles every ~4 s, more when checks overlapped.
# A short TTL cache keeps checks real (a configured but dead server is still caught) and caps the handshakes, like _openrouter_cache below.
_mcp_check_cache: dict[str, dict] = {}


MCP_CHECK_CACHE_TTL = 20


async def _check_mcp_server(name: str) -> dict:
    cached = _mcp_check_cache.get(name)
    if cached is not None and time.monotonic() - cached["at"] < MCP_CHECK_CACHE_TTL:
        return cached["result"]

    url = f"{BRIDGE_URL}/servers/{name}/sse"
    started = time.monotonic()
    try:
        async with asyncio.timeout(8):
            async with sse_client(url) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
        result = {
            "name": name,
            "ok": True,
            "tool_count": len(tools.tools),
            "ms": round((time.monotonic() - started) * 1000),
        }
    except Exception as exc:
        result = {"name": name, "ok": False, "error": str(exc)[:150]}

    _mcp_check_cache[name] = {"result": result, "at": time.monotonic()}
    return result


async def _gpu_stats() -> list[dict]:
    try:
        proc = await asyncio.create_subprocess_exec(
            "nvidia-smi",
            "--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu",
            "--format=csv,noheader,nounits",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=5)
    except Exception:
        return []

    gpus = []
    for line in out.decode(errors="replace").strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) != 6:
            continue
        idx, name, total, used, free, util = parts
        gpus.append({
            "index": int(idx), "name": name,
            "total_mib": int(total), "used_mib": int(used),
            "free_mib": int(free), "util_pct": int(util),
        })
    return gpus


async def _llama_models(client: httpx.AsyncClient) -> dict:
    try:
        resp = await client.get(f"{LLAMA_URL}/models", timeout=5)
        data = resp.json()
        entries = data.get("data", data) if isinstance(data, dict) else data
        loaded = []
        for e in entries if isinstance(entries, list) else []:
            if not isinstance(e, dict):
                continue
            raw = e.get("status")
            state = str(raw.get("value", "") if isinstance(raw, dict) else (raw or "")).lower()
            model_id = e.get("id") or e.get("name") or e.get("model")
            if model_id and state != "unloaded":
                loaded.append(model_id)
        return {"reachable": True, "loaded": loaded}
    except Exception as exc:
        return {"reachable": False, "error": str(exc)[:150]}


async def _sd_status(client: httpx.AsyncClient) -> dict:
    try:
        resp = await client.get(f"{SD_URL}/sdcpp/v1/capabilities", timeout=5)
        data = resp.json()
        model = data.get("model", {}) if isinstance(data, dict) else {}
        return {"reachable": True, "model": model.get("name") if isinstance(model, dict) else None}
    except Exception:
        return {"reachable": False}


# sd-server power control
# The image server is a systemd user unit (sd-server.service), so `systemctl --user` starts and stops it with no sudo or polkit. This backend inherits XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS; both are also passed explicitly in case the unit moves to a clean environment.
# The unit name is an allowlist dict: the endpoint takes a key from this map, never a unit name from the request, so a hostile request cannot name another unit or smuggle systemctl arguments.
# Not started on demand by an imagegen call: the ~7 GB model would block that request for a minute and claim VRAM as a side effect. An explicit switch keeps the cost and timing visible.
# Empty unless SD_UNIT is set. On macOS/Windows the switch reports unavailable instead of spawning systemctl.
SD_UNITS = {"sd": config.SD_UNIT} if config.SD_UNIT else {}


# Stop is SIGTERM + wait. Start has to mmap the diffusion model, VAE and text encoder, slow on a cold page cache. The timeout only bounds the wait for systemctl; the unit keeps starting either way.
SD_CONTROL_TIMEOUT = 90


def _sd_env() -> dict:
    """Environment for the systemctl calls, pinned to the login session.

    XDG_RUNTIME_DIR is normally already present; the old hardcoded
    /run/user/1000 assumed one particular uid and broke on every other
    account. If it is absent, systemctl can still find the user manager
    through the inherited environment, so nothing is invented here.
    """
    env = dict(os.environ)
    runtime = env.get("XDG_RUNTIME_DIR")
    if runtime:
        env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={runtime}/bus")
    return env


async def _systemctl(*args: str) -> dict:
    """Runs `systemctl --user <args>` and reports what it said.

    Never raises: every failure mode (no systemd, unit missing, permission
    problem) comes back as {"ok": False, "error": ...} so the switch can show
    the real reason instead of a generic failure.
    """
    try:
        proc = await asyncio.create_subprocess_exec(
            "systemctl", "--user", *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=_sd_env(),
        )
    except Exception as exc:
        return {"ok": False, "error": f"could not run systemctl: {exc}"}

    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=SD_CONTROL_TIMEOUT)
    except asyncio.TimeoutError:
        proc.kill()
        return {"ok": False, "error": "systemctl did not return in time"}

    text = (out or err).decode(errors="replace").strip()
    if proc.returncode != 0:
        return {"ok": False, "error": text[:300] or f"systemctl exited {proc.returncode}"}
    return {"ok": True, "output": text[:300]}


async def _unit_state(unit: str) -> dict:
    """ActiveState / SubState / UnitFileState for one unit, in one call.

    `show` prints `Key=Value` lines; a unit that does not exist on this system
    comes back with empty values and a non-zero exit, which is reported as
    `available: False` rather than as an error - the switch then renders as
    unavailable instead of broken.
    """
    result = await _systemctl("show", unit, "-p", "ActiveState", "-p", "SubState", "-p", "UnitFileState")
    if not result.get("ok"):
        return {"active": False, "available": False, "error": result.get("error")}

    fields = dict(
        line.split("=", 1)
        for line in str(result.get("output", "")).splitlines()
        if "=" in line
    )
    active_state = fields.get("ActiveState", "")
    if not active_state:
        return {"active": False, "available": False}

    return {
        "active": active_state in ("active", "activating", "reloading"),
        "available": True,
        "enabled": fields.get("UnitFileState") == "enabled",
        "state": active_state,
        # "running" vs "start" vs "exited" - a one-shot unit can be "active
        # (exited)", which must not read as a live server.
        "sub_state": fields.get("SubState", ""),
    }


async def sd_server_status(request: Request) -> JSONResponse:
    if not SD_UNITS:
        async with httpx.AsyncClient() as client:
            response = await _sd_status(client)
        return JSONResponse(
            {
                "available": False,
                "error": "sd-server control is not configured (set SD_UNIT)",
                "server": response,
            }
        )
    unit = SD_UNITS["sd"]
    state = await _unit_state(unit)
    # The HTTP probe and the unit state can disagree: active but still loading weights, or up but failed to bind. Report both so the switch shows "starting..." instead of flipping on early.
    async with httpx.AsyncClient() as client:
        response = await _sd_status(client)
    return JSONResponse({"unit": unit, **state, "server": response})


async def sd_server_control(request: Request) -> JSONResponse:
    if not SD_UNITS:
        return JSONResponse(
            {"ok": False, "available": False, "error": "sd-server control is not configured (set SD_UNIT)"},
            status_code=503,
        )
    unit = SD_UNITS["sd"]
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "expected JSON body"}, status_code=400)

    action = str(body.get("action", "")).lower()
    if action not in ("start", "stop", "restart"):
        return JSONResponse(
            {"ok": False, "error": "action must be start, stop or restart"}, status_code=400
        )

    result = await _systemctl(action, unit)
    # systemctl returns once the start job is queued (the unit is still activating), so the state read here is the honest one and the frontend polls for the rest.
    state = await _unit_state(unit)
    status = 200 if result.get("ok") else 500
    return JSONResponse({"action": action, "unit": unit, **state, **result}, status_code=status)


async def dashboard(request):
    async with httpx.AsyncClient() as client:
        mcp_results, gpus, llama, sd = await asyncio.gather(
            asyncio.gather(*(_check_mcp_server(n) for n in SERVER_NAMES)),
            _gpu_stats(),
            _llama_models(client),
            _sd_status(client),
        )
    return JSONResponse({
        "mcp_servers": list(mcp_results),
        "gpus": gpus,
        "llama_server": llama,
        "sd_server": sd,
        "generated_at": time.time(),
    })

