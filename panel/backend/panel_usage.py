"""Per-provider usage counters, daily rollups, usage pages and summaries."""

from __future__ import annotations

import asyncio
import json
import sys
import time
import urllib.request
from html import escape
from pathlib import Path
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
import config  # noqa: E402
import providers_other  # noqa: E402

from panel_catalogs import (
    _registered_id,
    _resolve_registered_model,
)
from panel_core import (
    OPENCODE_GO_BASE,
    OPENCODE_PLAN_CACHE_FILE,
    OPENCODE_PLAN_TTL_S,
    OPENCODE_USER_AGENT,
    PROVIDERS,
    SECRET_FILES,
    _chmod_600,
    _read_json_cache,
    _read_pinned,
    _secret_value,
    _write_json_cache,
)


# Read off the Usage table of OpenCode's console (pasted by the user 2026-09-13). Real data but a snapshot: OpenCode can change it, and there is no API to refetch it (opencode.ai/docs/go: console only).
# Keys are lowercased and despaced for loose matching in _opencode_5h_limit, as the live /models id format is unconfirmed. Value is "Est. requests / 5 hr", a proxy for the $12/5h cap that assumes one model.
OPENCODE_5H_REQUEST_ESTIMATES = {
    "kimik3": 110, "qwen3.8max": 160, "grok4.6": 169, "qwen3.7max": 170,
    "glm5.3": 220, "glm5.2": 880, "glm5.1": 880, "deepseekv4pro": 1050,
    "kimik2.6": 1150, "kimik2.7code": 1350, "hy4preview": 1350,
    "gpt5.6luna": 2050, "minimaxm3": 3200, "mimov2.5pro": 3250,
    "qwen3.6plus": 3300, "minimaxm2.7": 3400, "qwen3.7plus": 4300,
    "hy3": 4300, "qwen3.8flash": 5400, "glm5.3flash": 6320,
    "deepseekv4flashvisionexp": 6500, "longcat2.0": 11400,
    "deepseekv4flash": 13000, "deepseekv4.1flash": 6500,
    "mimov2.5": 30100, "musespark1.3contributor": 45300,
    "musespark1.2contributor": 45300,
}


def _normalize_model_key(s: str) -> str:
    return "".join(ch for ch in s.lower() if ch.isalnum() or ch == ".")


def _opencode_5h_limit(real_model_id: str) -> int | None:
    needle = _normalize_model_key(real_model_id)
    for key, limit in OPENCODE_5H_REQUEST_ESTIMATES.items():
        if key in needle or needle in key:
            return limit
    return None


OPENCODE_USAGE_FILE = config.STATE_DIR / "opencode-usage.json"


OPENCODE_USAGE_WINDOW_S = 5 * 3600


def _record_provider_usage(usage_file: Path, tag: str, registered_model_id: str, retention_s: float) -> None:
    """Appends one timestamp for this registered model id, dropping anything
    older than retention_s. Best-effort by design: a write failure here must
    never break the actual chat relay it is attached to, so every error is
    swallowed and only logged."""
    try:
        data: dict[str, list[float]] = {}
        if usage_file.exists():
            data = json.loads(usage_file.read_text(encoding="utf-8"))
        now = time.time()
        cutoff = now - retention_s
        times = [t for t in data.get(registered_model_id, []) if t > cutoff]
        times.append(now)
        data[registered_model_id] = times
        usage_file.parent.mkdir(parents=True, exist_ok=True)
        usage_file.write_text(json.dumps(data), encoding="utf-8")
        _chmod_600(usage_file)
    except Exception as exc:
        print(f"[{tag}] failed to record usage: {exc}", file=sys.stderr)


def _record_opencode_request(registered_model_id: str) -> None:
    _record_provider_usage(
        OPENCODE_USAGE_FILE, "opencode usage", registered_model_id, OPENCODE_USAGE_WINDOW_S * 2
    )
    _record_daily_usage("opencode")


# NIM keeps a longer history than OpenCode on purpose: it has no documented window to mirror and no official counter (see nim_usage), so local history is the whole value. 30 days answers "how much lately".
NIM_USAGE_FILE = config.STATE_DIR / "nim-usage.json"


NIM_USAGE_RETENTION_S = 30 * 24 * 3600


def _record_nim_request(registered_model_id: str) -> None:
    _record_provider_usage(NIM_USAGE_FILE, "nim usage", registered_model_id, NIM_USAGE_RETENTION_S)
    _record_daily_usage("nim")


# One recorder per provider that tracks usage locally. OpenRouter is absent on purpose: its API reports real usage (GET /api/v1/credits).
_USAGE_RECORDERS = {
    "opencode": _record_opencode_request,
    "nim": _record_nim_request,
}


# daily rollup, for the dashboard calendar
# The per-provider files cannot answer "how much on a given day" beyond their retention (OpenCode ten hours, NIM thirty days, OpenRouter no timestamps). A calendar needs one counter per day per provider, so each recorded request also bumps a day bucket.
# Requests are the unit all three share (the calendar colour); cost and tokens ride along where reported.
USAGE_HISTORY_FILE = config.STATE_DIR / "usage-history.json"


USAGE_HISTORY_DAYS = 400


# One-shot guard for the startup backfill (see usage_history).
_history_backfilled = False


def _day_key(offset_days: int = 0) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(time.time() - offset_days * 86400))


def _record_daily_usage(provider: str, *, cost: float | None = None, tokens: int | None = None) -> None:
    """Bump today's bucket for one provider - best-effort, like the recorders
    above: bookkeeping must never break the chat it is attached to."""
    try:
        data: dict = {}
        if USAGE_HISTORY_FILE.exists():
            data = json.loads(USAGE_HISTORY_FILE.read_text(encoding="utf-8"))
        bucket = data.setdefault(_day_key(), {}).setdefault(
            provider, {"requests": 0, "cost": 0.0, "tokens": 0}
        )
        bucket["requests"] = int(bucket.get("requests", 0)) + 1
        if cost:
            bucket["cost"] = round(float(bucket.get("cost", 0.0)) + float(cost), 8)
        if tokens:
            bucket["tokens"] = int(bucket.get("tokens", 0)) + int(tokens)
        cutoff = _day_key(USAGE_HISTORY_DAYS)
        data = {day: value for day, value in data.items() if day >= cutoff}
        USAGE_HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
        USAGE_HISTORY_FILE.write_text(json.dumps(data, indent=1, sort_keys=True), encoding="utf-8")
        _chmod_600(USAGE_HISTORY_FILE)
    except Exception as exc:
        print(f"[usage history] failed to record: {exc}", file=sys.stderr)


def _backfill_history_from_timestamps(usage_file: Path, provider: str) -> None:
    """One-shot, at startup: turn an existing timestamp list into day buckets
    so the calendar is not empty on the day this feature shipped.

    Counts are merged with `max`, not added: the file's history and the live
    rollup describe the same requests, so adding them would double-count every
    day that has both. Requests only - the timestamp files carry nothing else.
    """
    try:
        if not usage_file.exists():
            return
        stamps = json.loads(usage_file.read_text(encoding="utf-8"))
        per_day: dict[str, int] = {}
        for times in stamps.values():
            for stamp in times if isinstance(times, list) else []:
                per_day[_day_key(int((time.time() - float(stamp)) // 86400))] = (
                    per_day.get(_day_key(int((time.time() - float(stamp)) // 86400)), 0) + 1
                )
        if not per_day:
            return
        data: dict = {}
        if USAGE_HISTORY_FILE.exists():
            data = json.loads(USAGE_HISTORY_FILE.read_text(encoding="utf-8"))
        for day, count in per_day.items():
            bucket = data.setdefault(day, {}).setdefault(
                provider, {"requests": 0, "cost": 0.0, "tokens": 0}
            )
            bucket["requests"] = max(int(bucket.get("requests", 0)), count)
        USAGE_HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
        USAGE_HISTORY_FILE.write_text(json.dumps(data, indent=1, sort_keys=True), encoding="utf-8")
        _chmod_600(USAGE_HISTORY_FILE)
        print(f"[usage history] backfilled {provider}: {len(per_day)} day(s)", file=sys.stderr)
    except Exception as exc:
        print(f"[usage history] backfill failed: {exc}", file=sys.stderr)


async def usage_history(request: Request) -> JSONResponse:
    """Per-day usage for the dashboard calendar, oldest first, one entry per
    day whether or not anything was recorded that day (the calendar needs the
    gaps: an empty square is information)."""
    global _history_backfilled
    if not _history_backfilled:
        _history_backfilled = True
        await asyncio.to_thread(_backfill_history_from_timestamps, NIM_USAGE_FILE, "nim")
        await asyncio.to_thread(_backfill_history_from_timestamps, OPENCODE_USAGE_FILE, "opencode")
    try:
        days = max(1, min(int(request.query_params.get("days", "90")), USAGE_HISTORY_DAYS))
    except ValueError:
        days = 90
    data: dict = {}
    if USAGE_HISTORY_FILE.exists():
        try:
            data = json.loads(USAGE_HISTORY_FILE.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    out = []
    for i in range(days - 1, -1, -1):
        day = _day_key(i)
        per = data.get(day, {}) or {}
        out.append(
            {
                "date": day,
                "providers": {
                    name: {
                        "cost": float(value.get("cost", 0.0)),
                        "requests": int(value.get("requests", 0)),
                        "tokens": int(value.get("tokens", 0)),
                    }
                    for name, value in per.items()
                },
                "total": sum(int(value.get("requests", 0)) for value in per.values()),
            }
        )
    return JSONResponse({"days": out, "unit": "requests"})


def _usage_counts(usage_file: Path, registered: str) -> tuple[int, int, int]:
    """(count_5h, count_24h, count_total) for one registered model id. All
    zeroes when the file is missing or unreadable - an untracked model is not
    an error, it is just a model that has not been used since this existed."""
    try:
        data = json.loads(usage_file.read_text(encoding="utf-8")) if usage_file.exists() else {}
        times = data.get(registered, [])
        now = time.time()
        return (
            sum(1 for t in times if t > now - OPENCODE_USAGE_WINDOW_S),
            sum(1 for t in times if t > now - 24 * 3600),
            len(times),
        )
    except Exception:
        return 0, 0, 0


async def opencode_plan_usage(request: Request) -> JSONResponse:
    """Live OpenCode Go plan allowance, straight from OpenCode's own API.

    Unlike /api/opencode/usage (a local request count against hand-read
    estimates), this queries GET /usage on the Go endpoint, which returns the
    real three-window allowance: rolling 5h, weekly and monthly, each with a
    percent used and a reset timestamp. Still in plan mode, so \"plan mode
    usage\" here means the Go plan's windows.

    Read-through cached for OPENCODE_PLAN_TTL_S: the panel polls every 4s and
    this endpoint is a third-party call - without the cache the sidebar would
    hammer opencode.ai 900 times an hour for a figure that moves slowly. The
    cache stores the last good payload, so a transient upstream failure still
    shows the previous numbers (flagged stale) instead of blanking the row.
    """
    cached = _read_json_cache(OPENCODE_PLAN_CACHE_FILE)
    if cached and (time.time() - cached.get("fetched_at", 0)) < OPENCODE_PLAN_TTL_S:
        return JSONResponse({**cached, "cached": True})

    key = _secret_value("opencode")
    if not key:
        return JSONResponse({"error": "no opencode key configured"}, status_code=404)

    req = urllib.request.Request(
        f"{OPENCODE_GO_BASE}/usage",
        headers={
            "Accept": "application/json",
            "User-Agent": OPENCODE_USER_AGENT,
            "x-opencode-session": "panel-backend",
            "Authorization": f"Bearer {key}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read())
    except Exception as exc:
        if cached:
            return JSONResponse({**cached, "cached": True, "stale": True,
                                 "error": f"upstream failed, showing last good: {exc}"})
        return JSONResponse({"error": f"OpenCode usage unavailable: {exc}"}, status_code=502)

    # Shape: {"usage": {"rolling"|"weekly"|"monthly": {status, percent, resetsAt}}}
    usage = payload.get("usage") if isinstance(payload, dict) else None
    if not isinstance(usage, dict):
        return JSONResponse({"error": "unexpected usage shape", "raw": payload}, status_code=502)

    out = {
        "fetched_at": time.time(),
        "keys": [
            {
                "window": name,
                "status": (usage.get(name) or {}).get("status"),
                "percent": round(float((usage.get(name) or {}).get("percent") or 0), 1),
                "resets_at": (usage.get(name) or {}).get("resetsAt"),
            }
            for name in ("rolling", "weekly", "monthly")
            if isinstance(usage.get(name), dict)
        ],
        "cached": False,
    }
    _write_json_cache(OPENCODE_PLAN_CACHE_FILE, out)
    return JSONResponse(out)


async def opencode_usage(request: Request) -> JSONResponse:
    """Local, estimated usage for one pinned OpenCode model - NOT official
    OpenCode data (see OPENCODE_5H_REQUEST_ESTIMATES's docstring for why
    none exists). `model` query param is the router-registered id
    ("opencode/<sanitized-real-id>"), matching what the web UI's context
    gauge already has as gauge.activeModelId.

    Superseded for the sidebar by /api/opencode/plan-usage (the real Go plan
    allowance); kept because the per-model request count it returns is the
    only per-model figure available and the chat badge still reads it."""
    registered = request.query_params.get("model", "")
    resolved = _resolve_registered_model(registered)
    if resolved is None or resolved[0] != "opencode":
        return JSONResponse({"error": "not a pinned opencode model"}, status_code=404)
    _, real_id = resolved

    count_5h, _, _ = _usage_counts(OPENCODE_USAGE_FILE, registered)
    limit_5h = _opencode_5h_limit(real_id)
    return JSONResponse({
        "real_id": real_id,
        "count_5h": count_5h,
        "limit_5h": limit_5h,
        "limit_is_estimate": True,
    })


async def nim_usage(request: Request) -> JSONResponse:
    """Local NIM usage, per pinned model, over three windows.

    NOT official NVIDIA data, and unlike OpenCode there is not even an
    *estimate* of a remaining allowance to compare against. NVIDIA's NIM API
    exposes no usage or credit figure at all (checked live 2026-09-14): all of
    /v1/usage, /v1/credits, /v1/quota, /v1/users/me and /v1/billing/usage
    answer `404 page not found`, and neither /v1/models nor a real chat
    completion carry any rate-limit, credit or quota header. Free-tier credits
    are visible only inside the build.nvidia.com console, behind a browser
    session. So what this counts is what THIS box actually sent - the only
    figure obtainable programmatically - and it says so in the response
    itself (`limit_known: false`) rather than inventing a denominator."""
    now = time.time()
    models = []
    for entry in _read_pinned("nim"):
        registered = _registered_id("nim", entry["id"])
        c5, c24, total = _usage_counts(NIM_USAGE_FILE, registered)
        models.append({
            "registered_id": registered,
            "real_id": entry["id"],
            "name": entry.get("name") or entry["id"],
            "count_5h": c5,
            "count_24h": c24,
            "count_total": total,
        })
    models.sort(key=lambda m: m["count_total"], reverse=True)
    return JSONResponse({
        "models": models,
        "count_5h_all": sum(m["count_5h"] for m in models),
        "count_24h_all": sum(m["count_24h"] for m in models),
        "count_total_all": sum(m["count_total"] for m in models),
        "limit_known": False,
        "retention_days": NIM_USAGE_RETENTION_S // 86400,
        "tracked_file": str(NIM_USAGE_FILE),
        "checked_at": now,
    })


_USAGE_PAGE_CSS = """
body { background:#111; color:#e6e6e6; font:14px ui-monospace,SFMono-Regular,Menlo,monospace;
       margin:0; padding:28px; }
h1 { font-size:16px; font-weight:600; margin:0 0 6px; }
p.sub { color:#8a8a8a; margin:0 0 20px; max-width:70ch; line-height:1.5; }
table { border-collapse:collapse; width:100%; max-width:900px; }
th, td { text-align:left; padding:7px 12px; border-bottom:1px solid #262626; }
th { color:#8a8a8a; font-weight:500; font-size:12px; text-transform:uppercase;
     letter-spacing:.04em; }
td.num { text-align:right; font-variant-numeric:tabular-nums; }
.zero { color:#555; }
.warn { background:#2a2210; border-left:3px solid #b58900; padding:10px 14px;
        margin:0 0 20px; max-width:900px; color:#d8c98a; line-height:1.5; }
.foot { color:#666; font-size:12px; margin-top:22px; max-width:900px; line-height:1.6; }
code { color:#7fb3d5; }
"""


def _usage_page_html(title: str, subtitle: str, note: str, models: list[dict],
                     totals: tuple[int, int, int], footer: str) -> str:
    """A self-contained usage page, served straight from this backend.

    Deliberately plain HTML/CSS with no dependency on the Svelte panel: the
    panel pages are compiled into llama-server's own UI bundle, so showing a
    number there means a full makepkg rebuild of llama.cpp. This file is
    Python, so it restarts in two seconds - the counter is visible long
    before any rebuild happens, and keeps working across one."""

    def row(m: dict) -> str:
        zero = ' class="zero"' if not m["count_total"] else ""
        cells = "".join(
            f'<td class="num"{zero}>{n}</td>' for n in (m["count_5h"], m["count_24h"], m["count_total"])
        )
        return (
            f'<tr><td>{escape(m["name"])}<br><span class="zero">{escape(m["real_id"])}</span></td>'
            f"{cells}</tr>"
        )

    body = "".join(row(m) for m in models) or (
        '<tr><td colspan="4" class="zero">No pinned models yet.</td></tr>'
    )
    total_row = "".join(f'<td class="num"><b>{n}</b></td>' for n in totals)
    note_html = f'<div class="warn">{escape(note)}</div>' if note else ""
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>{escape(title)}</title><style>{_USAGE_PAGE_CSS}</style></head><body>
<h1>{escape(title)}</h1>
<p class="sub">{escape(subtitle)}</p>
{note_html}
<table><thead><tr><th>Model</th><th class="num">5h</th><th class="num">24h</th>
<th class="num">total (30d)</th></tr></thead>
<tbody>{body}
<tr><td><b>all pinned models</b></td>{total_row}</tr>
</tbody></table>
<p class="foot">{footer}</p>
</body></html>"""


async def nim_usage_page(request: Request) -> Response:
    data = json.loads((await nim_usage(request)).body)
    note = (
        "NVIDIA exposes no usage or credit figure through its API at all - "
        "/v1/usage, /v1/credits, /v1/quota, /v1/users/me and /v1/billing/usage all "
        "answer 404, and no rate-limit or credit header comes back on a real chat "
        "completion either. These are counts of requests THIS machine sent, since "
        "that is the only number obtainable programmatically. Remaining free-tier "
        "credits are visible only in the build.nvidia.com console."
    )
    footer = (
        "Counted in <code>_record_nim_request</code> on every successful relay, "
        f"one timestamp per request, kept for {data['retention_days']} days in "
        f"<code>{escape(data['tracked_file'])}</code>. A request that NVIDIA "
        "rejects never reaches the counter, so 429s are not included. Page "
        "refreshes itself every 15s."
    )
    html_doc = _usage_page_html(
        "NVIDIA NIM usage (local count)",
        "Requests this box sent to integrate.api.nvidia.com, per pinned model.",
        note,
        data["models"],
        (data["count_5h_all"], data["count_24h_all"], data["count_total_all"]),
        footer,
    )
    return Response(content=html_doc, media_type="text/html")


async def opencode_usage_page(request: Request) -> Response:
    """The OpenCode counterpart. /api/opencode/usage already existed but had
    no consumer anywhere - it was only ever callable by hand with a model id.
    Same page, same renderer, and it does show a real denominator because
    OpenCode's 5h estimate table exists."""
    data = json.loads((await nim_usage(request)).body)  # totals shape is identical
    models = []
    for entry in _read_pinned("opencode"):
        registered = _registered_id("opencode", entry["id"])
        c5, c24, total = _usage_counts(OPENCODE_USAGE_FILE, registered)
        models.append({
            "registered_id": registered,
            "real_id": entry["id"],
            "name": f"{entry.get('name') or entry['id']}  [{c5}/{_opencode_5h_limit(entry['id']) or '?'} est. 5h cap]",
            "count_5h": c5,
            "count_24h": c24,
            "count_total": total,
        })
    models.sort(key=lambda m: m["count_5h"], reverse=True)
    note = (
        "OpenCode Go has no usage API either (console-only), so the 5h cap shown "
        "per model is a snapshot of estimates read off that console on 2026-09-13, "
        "not a live limit. Requests that OpenCode rejected (429 quota, 403 region) "
        "are not counted - only accepted ones."
    )
    footer = (
        "Counted in <code>_record_opencode_request</code>, kept for 10h in "
        f"<code>{escape(str(OPENCODE_USAGE_FILE))}</code>. Page refreshes every 15s."
    )
    html_doc = _usage_page_html(
        "OpenCode Go usage (local count)",
        "Accepted requests this box sent to opencode.ai/zen/go, per pinned model.",
        note,
        models,
        (sum(m["count_5h"] for m in models), sum(m["count_24h"] for m in models),
         sum(m["count_total"] for m in models)),
        footer,
    )
    return Response(content=html_doc, media_type="text/html")


# OpenRouter spend per registered model, from the usage block on each final chunk (see the relay). A running total computed here: /api/v1/credits is account-wide. Kept forever: a 30-day trim would make a money total go down.
OPENROUTER_SPEND_FILE = config.STATE_DIR / "openrouter-spend.json"


def _record_openrouter_spend(registered_model_id: str, usage: dict) -> None:
    """Best-effort, same contract as _record_provider_usage: never break the
    stream it is attached to. Only the fields actually present are trusted -
    OpenRouter's usage block varies by provider (some include cached_tokens,
    some cost as a string, some omit cost entirely for :free models)."""
    try:
        data: dict = {}
        if OPENROUTER_SPEND_FILE.exists():
            data = json.loads(OPENROUTER_SPEND_FILE.read_text(encoding="utf-8"))
        entry = data.get(registered_model_id) or {
            "cost": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "requests": 0,
        }
        cost = usage.get("cost")
        if cost is not None:
            entry["cost"] = round(float(entry.get("cost", 0.0)) + float(cost), 8)
        for key in ("prompt_tokens", "completion_tokens"):
            if usage.get(key) is not None:
                entry[key] = int(entry.get(key, 0)) + int(usage[key])
        entry["requests"] = int(entry.get("requests", 0)) + 1
        entry["last_cost"] = float(cost) if cost is not None else entry.get("last_cost")
        entry["last_at"] = time.time()
        data[registered_model_id] = entry
        OPENROUTER_SPEND_FILE.parent.mkdir(parents=True, exist_ok=True)
        OPENROUTER_SPEND_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")
        _chmod_600(OPENROUTER_SPEND_FILE)
        # OpenRouter keeps no per-request timestamps of its own here, so the
        # daily rollup is the only place its history accrues.
        _record_daily_usage(
            "openrouter",
            cost=float(cost) if cost is not None else None,
            tokens=(int(usage["prompt_tokens"]) + int(usage["completion_tokens"]))
            if usage.get("prompt_tokens") is not None and usage.get("completion_tokens") is not None
            else None,
        )
    except Exception as exc:
        print(f"[openrouter spend] failed to record: {exc}", file=sys.stderr)


async def provider_usage(request: Request) -> JSONResponse:
    """Everything the chat UI's gauge needs about ONE pinned model, shaped by
    what its provider can actually report:

    - opencode: request counts + the 5h cap estimate read off its console
      (OpenCode exposes no usage API), so the gauge can draw a real fraction.
    - nim: request counts only. There is no denominator to draw - NVIDIA
      publishes no usage figure through its API at all (see nim_usage).
    - openrouter: spend in USD plus token totals accumulated locally from the
      usage block on each response, because /api/v1/credits is account-wide.

    `model` is the router-registered id, exactly what the web UI's context
    gauge already carries as activeModelId."""
    registered = request.query_params.get("model", "").strip()
    resolved = _resolve_registered_model(registered)
    if resolved is None:
        return JSONResponse({"error": f"{registered!r} is not a pinned remote model"}, status_code=404)
    provider, real_id = resolved

    payload: dict = {"provider": provider, "registered_id": registered, "real_id": real_id}

    if provider == "openrouter":
        spend: dict = {}
        try:
            if OPENROUTER_SPEND_FILE.exists():
                spend = json.loads(OPENROUTER_SPEND_FILE.read_text(encoding="utf-8")).get(registered) or {}
        except Exception:
            spend = {}
        payload.update({
            "kind": "spend",
            "cost": round(float(spend.get("cost", 0.0)), 6),
            "last_cost": spend.get("last_cost"),
            "requests": int(spend.get("requests", 0)),
            "prompt_tokens": int(spend.get("prompt_tokens", 0)),
            "completion_tokens": int(spend.get("completion_tokens", 0)),
            "tracked_since": "first relayed call since 2026-09-14",
        })
    elif provider in ("opencode", "nim"):
        usage_file = OPENCODE_USAGE_FILE if provider == "opencode" else NIM_USAGE_FILE
        c5, c24, total = _usage_counts(usage_file, registered)
        limit = _opencode_5h_limit(real_id) if provider == "opencode" else None
        payload.update({
            "kind": "requests",
            "count_5h": c5,
            "count_24h": c24,
            "count_total": total,
            "limit_5h": limit,
            "limit_is_estimate": provider == "opencode",
            "limit_known": limit is not None,
        })
    else:
        # No recorder exists for this provider, so there is no figure. It used to fall through to NIM's usage file and report NVIDIA's counts under nine other names (see _provider_usage_summary).
        payload.update({"kind": "none", "why": _no_usage_note(provider)})
    return JSONResponse(payload)


async def openrouter_usage_page(request: Request) -> Response:
    """Per-model spend, the one provider where "how much is gone" means money
    rather than a request count. Account-wide totals exist in OpenRouter's own
    API (/api/v1/credits) but per-model figures do not, so these are sums of
    the usage.cost blocks this relay has seen since 2026-09-14."""
    spend: dict = {}
    try:
        if OPENROUTER_SPEND_FILE.exists():
            spend = json.loads(OPENROUTER_SPEND_FILE.read_text(encoding="utf-8"))
    except Exception:
        spend = {}

    rows = []
    for entry in _read_pinned("openrouter"):
        registered = _registered_id("openrouter", entry["id"])
        s = spend.get(registered) or {}
        rows.append((entry["id"], entry.get("name") or entry["id"], s))
    rows.sort(key=lambda r: float(r[2].get("cost", 0.0)), reverse=True)

    total = sum(float(r[2].get("cost", 0.0)) for r in rows)
    body = "".join(
        f'<tr><td>{escape(name)}<br><span class="zero">{escape(real)}</span></td>'
        f'<td class="num">${float(s.get("cost", 0.0)):.6f}</td>'
        f'<td class="num">{"$" + format(float(s["last_cost"]), ".6f") if s.get("last_cost") is not None else "-"}</td>'
        f'<td class="num">{int(s.get("requests", 0))}</td>'
        f'<td class="num">{int(s.get("prompt_tokens", 0)) + int(s.get("completion_tokens", 0))}</td></tr>'
        for real, name, s in rows
    ) or '<tr><td colspan="5" class="zero">No pinned models yet.</td></tr>'

    html_doc = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>OpenRouter spend (local count)</title><style>{_USAGE_PAGE_CSS}</style></head><body>
<h1>OpenRouter spend (local count)</h1>
<p class="sub">What each pinned OpenRouter model has cost, summed from the
<code>usage.cost</code> block of every response relayed by this box.</p>
<div class="warn">OpenRouter reports account-wide credit usage over its API
(<code>GET /api/v1/credits</code>, currently 11 credits total) but publishes no
per-model figure, so these are locally accumulated totals rather than a query of
its ledger. Counting starts 2026-09-14, when <code>usage: {{include: true}}</code>
was first requested on relayed calls.</div>
<table><thead><tr><th>Model</th><th class="num">spent</th><th class="num">last msg</th>
<th class="num">requests</th><th class="num">tokens</th></tr></thead>
<tbody>{body}
<tr><td><b>all pinned models</b></td><td class="num"><b>${total:.6f}</b></td>
<td colspan="3"></td></tr>
</tbody></table>
<p class="foot">Stored in <code>{escape(str(OPENROUTER_SPEND_FILE))}</code>. Total is
kept indefinitely - trimming it on a timer would make a money figure decrease.
Page refreshes every 15s.</p>
</body></html>"""
    return Response(content=html_doc, media_type="text/html")


OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits"


_openrouter_credits_cache: dict = {"data": None, "at": 0.0}


OPENROUTER_CREDITS_TTL = 60


async def _openrouter_account_usage() -> dict | None:
    """Account-wide credits straight from OpenRouter's own API - the one usage
    figure that provider actually publishes (total_credits / total_usage, in
    USD). Cached for 60s: the right-bar panel polls usage every 4s, and this
    is the one call in that fetch that leaves the box. On failure returns the
    last known good value with its cache entry kept, so a flaky response turns
    into a stale number rather than a disappearing line."""
    now = time.monotonic()
    cached = _openrouter_credits_cache["data"]
    if cached is not None and now - _openrouter_credits_cache["at"] < OPENROUTER_CREDITS_TTL:
        return cached
    key_path = SECRET_FILES["openrouter"]
    try:
        if not key_path.exists() or key_path.stat().st_size == 0:
            return cached
        key = key_path.read_text(encoding="utf-8").strip()
        async with httpx.AsyncClient() as client:
            resp = await client.get(
                OPENROUTER_CREDITS_URL, headers={"Authorization": f"Bearer {key}"}, timeout=15
            )
            resp.raise_for_status()
        data = resp.json().get("data") or {}
        payload = {
            "total_credits": float(data.get("total_credits") or 0.0),
            "total_usage": float(data.get("total_usage") or 0.0),
            "fetched_at": time.time(),
        }
        _openrouter_credits_cache["data"] = payload
        _openrouter_credits_cache["at"] = now
        return payload
    except Exception as exc:
        if cached is not None:
            print(f"[openrouter credits] stale cache served ({exc})", file=sys.stderr)
        return cached


# The one wired provider whose vendor publishes no usage figure either. The nine
# catalog providers carry their own wording in providers_other.
_NO_USAGE_NOTES = {
    "zai": "Z.ai publishes no usage or balance figure through its /paas/v4 API.",
}


def _no_usage_note(provider: str) -> str:
    """Why a provider has no usage figure - the sentence the UI shows instead of
    a row of zeros.

    Zeros are the wrong answer here and were the bug this replaces: they read as
    "measured, and you used none", when the truth is that there is no figure to
    measure. See the two callers for the fallback that used to make every
    unknown provider report NVIDIA's request counts."""
    if provider in providers_other.OTHER_PROVIDERS:
        return providers_other.usage_note(provider)
    return _NO_USAGE_NOTES.get(provider, f"{provider} publishes no usage figure through its API.")


def _provider_usage_summary(provider: str) -> dict:
    """Aggregate over that provider's pinned models, for the right-bar rows.

    The chat-form badge is per model; this is the whole-provider picture the
    section rows want. NIM's retention (30d) and OpenCode's (10h) differ, and
    only OpenCode has any cap estimate to name - so the response carries the
    raw windows and lets the UI decide what to say."""
    ids = [(e["id"], _registered_id(provider, e["id"])) for e in _read_pinned(provider)]
    if provider == "openrouter":
        spend: dict = {}
        try:
            if OPENROUTER_SPEND_FILE.exists():
                spend = json.loads(OPENROUTER_SPEND_FILE.read_text(encoding="utf-8"))
        except Exception:
            spend = {}
        cost = 0.0
        requests = tokens = 0
        for _, reg in ids:
            s = spend.get(reg) or {}
            cost += float(s.get("cost", 0.0))
            requests += int(s.get("requests", 0))
            tokens += int(s.get("prompt_tokens", 0)) + int(s.get("completion_tokens", 0))
        return {"kind": "spend", "cost": round(cost, 6), "requests": requests, "tokens": tokens}

    if provider not in ("opencode", "nim"):
        # The panel counts nothing for this provider, so it reports no figure instead of another provider's. It used to fall through to NIM's usage file for unknown providers.
        return {"kind": "none", "why": _no_usage_note(provider)}

    usage_file = OPENCODE_USAGE_FILE if provider == "opencode" else NIM_USAGE_FILE
    c5 = c24 = total = 0
    for _, reg in ids:
        a, b, c = _usage_counts(usage_file, reg)
        c5 += a
        c24 += b
        total += c
    return {
        "kind": "requests",
        "count_5h": c5,
        "count_24h": c24,
        "count_total": total,
        "total_window": "10h" if provider == "opencode" else "30d",
        "limit_known": provider == "opencode",
    }


async def usage_summary(request: Request) -> JSONResponse:
    """Everything the right-bar's provider sections display, in one call.

    Per provider: the aggregate of that provider's own kind of usage - local
    request totals (OpenCode, NVIDIA NIM: neither publishes usage over their
    API), local spend sums plus the account-wide credit figure OpenRouter does
    publish, and for everyone else the explicit "none" _provider_usage_summary
    returns. The loop is over the whole registry rather than a literal tuple,
    which is also what fixed zai's absence from this response."""
    providers = {}
    for name in PROVIDERS:
        summary = _provider_usage_summary(name)
        summary["pinned"] = len(_read_pinned(name))
        providers[name] = summary
    return JSONResponse({
        "providers": providers,
        "openrouter_account": await _openrouter_account_usage(),
        "note": (
            "opencode/nim figures are counts collected locally by this panel; "
            "openrouter_account is OpenRouter's own account-wide USD figure; "
            "providers answering kind 'none' publish no usage figure at all (see their why)."
        ),
    })

