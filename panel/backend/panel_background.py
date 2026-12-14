"""Background tasks and relay task listing from the journal."""

from __future__ import annotations

import re
import subprocess
import sys
import time
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_catalogs import (
    OPENROUTER_MODELS_URL,
    _openrouter_cache,
    _registered_id,
)
from panel_core import (
    PROVIDERS,
    _read_pinned,
)
from panel_dashboard import (
    _llama_models,
)
from panel_model_info import (
    _load_context_limits,
    _openrouter_context_length,
)


# Background tasks: work that is happening but not finished (the remote relay, router model loads, their systemd units).
# Without this a /compact that fans out into dozens of model calls, or a relay stuck in its repair loop, looks like an idle UI.

# Relay lines this endpoint understands, newest first. They are the relay's own prints (see remote_chat_completions); nothing extra is logged for the panel.
# The unit whose journal is read. Empty on a packaged install; set JOURNAL_UNIT=mcp-panel-backend to restore the view.
_TASK_LOG_UNIT = config.JOURNAL_UNIT


# A relay request with no newer line for this long counts as finished: the relay prints one line per upstream attempt, so a gap means it succeeded silently or died.
_TASK_STALE_SECONDS = 45


# Lines that mean the relay is retrying, copied from remote_chat_completions' own prints:
#   "{model!r} rejected {note}; retrying ({repair_attempts})"
#   "{model!r} rejected before streaming: HTTP {status}: ..."
#   "{model!r} rejected the history shape but nothing repairable..."
# Do not infer a loop from the message count growing: a healthy multi-turn agent chat does that. A loop needs a real rejection in the log.
_RELAY_REJECT_PATTERNS = (
    re.compile(r"rejected .*; retrying \((\d+)\)"),
    re.compile(r"rejected before streaming: HTTP (\d+)"),
    re.compile(r"rejected the history shape"),
)


def _journal_lines(unit: str, since: str = "-15min", limit: int = 400) -> list[str]:
    """journalctl output as a list, or [] when journalctl is unavailable.

    Never raises: this is a diagnostic surface, and a machine without
    journald (or with the unit renamed) should show an empty task list rather
    than break the whole dashboard."""
    if not unit or not sys.platform.startswith("linux"):
        return []
    try:
        proc = subprocess.run(
            ["journalctl", "--user", "-u", unit, "--since", since,
             "-n", str(limit), "--no-pager", "-o", "cat"],
            capture_output=True, text=True, timeout=5,
        )
        if proc.returncode != 0:
            return []
        return proc.stdout.splitlines()
    except Exception:
        return []


def _relay_tasks(lines: list[str]) -> list[dict]:
    """Fold the relay's request lines into one row per (provider, model).

    The relay prints "[{provider} relay] -> '{model}': N messages, tools=[...]"
    once per upstream attempt, and prints a separate "rejected ..." line only
    when an attempt failed and is being repaired. Those rejection lines are the
    sole basis for `looping`: several turns of one conversation look identical
    to several retries of one request from the message count alone, so the
    count is reported but never used to decide that something is stuck.
    """
    request_re = re.compile(r"\[(\w+) relay\] -> '([^']+)': (\d+) messages, tools=(\S+)")
    reject_re = re.compile(r"\[(\w+) relay\] '([^']+)' (rejected .*)")

    seen: dict[tuple[str, str], dict] = {}
    order: list[tuple[str, str]] = []

    def row_for(provider: str, model: str) -> dict:
        key = (provider, model)
        if key not in seen:
            order.append(key)
            seen[key] = {
                "kind": "relay",
                "provider": provider,
                "model": model,
                "messages": 0,
                "first_messages": 0,
                "turns": 0,
                "rejections": 0,
                "last_rejection": None,
                "tools": None,
            }
        return seen[key]

    for line in lines:
        rm = request_re.search(line)
        if rm:
            row = row_for(rm.group(1), rm.group(2))
            count, tools = int(rm.group(3)), rm.group(4)
            if row["turns"] == 0:
                row["first_messages"] = count
            row["turns"] += 1
            row["messages"] = count
            row["tools"] = None if tools == "None" else len(tools.split(","))
            continue

        jm = reject_re.search(line)
        if jm:
            row = row_for(jm.group(1), jm.group(2))
            row["rejections"] += 1
            # kept for the tooltip: the actual reason beats a bare count
            row["last_rejection"] = jm.group(3).strip()[:160]

    rows = [seen[k] for k in order]
    for row in rows:
        row["grew_by"] = row["messages"] - row["first_messages"]
        # A loop is evidence, not shape: the relay prints these lines only while repairing a failed attempt. Two or more on one model means repair is not converging.
        row["looping"] = row["rejections"] >= 2
        row["rejected"] = row["rejections"] > 0
    return rows


async def context_limits(request: Request) -> JSONResponse:
    """What this backend knows about each pinned remote model's context
    window. Keys are the registered ids (provider-prefixed, like the pin
    listings return). Sources differ and the value must say which:
      - "source": "learned"   - captured from an upstream token-limit error
      - "source": "seeded"    - hand-entered, may not be verified upstream
      - "source": "catalog"   - OpenRouter's own published context_length
    Providers whose APIs publish nothing (OpenCode, NVIDIA NIM) show "learned"
    only when a relay overflow has actually been seen for them, so the absence
    of a row is an honest "this has never overflowed here", not a bug.
    """
    learned = _load_context_limits()
    sizes: dict[str, dict] = {k: {"context": v, "source": "learned"} for k, v in learned.items()}

    # Catalog pass: enrich every openrouter pin from its own catalog entry.
    try:
        rows = (_openrouter_cache.get("data") or {}).get("data", []) or []
        if not rows:
            async with httpx.AsyncClient() as client:
                resp = await client.get(OPENROUTER_MODELS_URL, timeout=15)
                resp.raise_for_status()
                _openrouter_cache["data"] = resp.json()
                _openrouter_cache["at"] = time.monotonic()
            rows = (_openrouter_cache.get("data") or {}).get("data", []) or []
        by_id = {r.get("id"): r for r in rows if isinstance(r, dict)}
        for provider in PROVIDERS:
            pinned = _read_pinned(provider)
            for entry in pinned:
                registered = _registered_id(provider, entry["id"])
                if registered in sizes:
                    continue  # learned wins, the same rule as _context_window
                ctx = await _openrouter_context_length(entry["id"])
                if ctx:
                    sizes[registered] = {"context": ctx, "source": "catalog"}
    except Exception:
        pass

    return JSONResponse({"models": sizes})


async def background_tasks(request: Request) -> JSONResponse:
    """In-flight work worth watching while debugging /compact and the relays.

    Deliberately read-only and best-effort: every source is optional, and a
    source that fails contributes nothing rather than failing the request.
    The panel polls this on its normal dashboard cadence.
    """
    relay = _relay_tasks(_journal_lines(_TASK_LOG_UNIT))

    models: list[dict] = []
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(4.0, connect=3.0)) as client:
            listing = await _llama_models(client)
        for entry in listing.get("models", []) or []:
            state = entry.get("state") or entry.get("status")
            if state in ("loading", "downloading"):
                models.append({
                    "kind": "model_load",
                    "model": entry.get("id") or entry.get("name"),
                    "state": state,
                    "progress": entry.get("progress"),
                })
    except Exception:
        pass

    return JSONResponse({
        "tasks": relay + models,
        "relay": relay,
        "model_loads": models,
        "context_limits": _load_context_limits(),
        "generated_at": time.time(),
        "stale_after_seconds": _TASK_STALE_SECONDS,
    })

