"""Context limits and per-model info."""

from __future__ import annotations

import json
import re
import sys
import time
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_catalogs import (
    OPENROUTER_MODELS_URL,
    _evren_text_only,
    _openrouter_cache,
    _registered_id,
)
from panel_core import (
    PROVIDERS,
    _read_pinned,
)


# Learned context-window limits of remote models. The UI gauge reads /props n_ctx, which is 0 for a pinned remote model, and the real limit only showed in a rejection like "exceeded model token limit: 262144 (requested: 502873)" (Console Go, 2026-09-16).
# Each such rejection records the limit under the model's registered id, and router_props() answers /props with it, so the gauge reflects the real limit.
# Max wins across sightings: a larger value is corrected by the next real rejection, a smaller one would block a chat that has really grown past it.
CONTEXT_LIMITS_FILE = config.STATE_DIR / "remote-context-limits.json"


def _load_context_limits() -> dict[str, int]:
    try:
        data = json.loads(CONTEXT_LIMITS_FILE.read_text())
        return {str(k): int(v) for k, v in data.items() if isinstance(v, (int, float)) and v > 0}
    except FileNotFoundError:
        return {}
    except Exception as exc:  # corrupt file is never worth losing relays over
        print(f"[context-limits] unreadable {CONTEXT_LIMITS_FILE}: {exc}", file=sys.stderr)
        return {}


def _record_context_limit(registered_id: str, limit: int) -> None:
    """Persist one learned limit for the router-registered model id. Atomic
    enough for a single-writer process; reads-then-merges rather than
    clobbering so concurrent sightings can't erase each other."""
    if limit <= 0:
        return
    limits = _load_context_limits()
    if limits.get(registered_id) == limit:
        return
    limits[registered_id] = max(limit, limits.get(registered_id, 0))
    CONTEXT_LIMITS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = CONTEXT_LIMITS_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(limits, indent=2, sort_keys=True))
    tmp.replace(CONTEXT_LIMITS_FILE)


def _context_limit_for(registered_id: str) -> int | None:
    return _load_context_limits().get(registered_id)


async def _context_window(registered_id: str, real_id: str) -> int | None:
    """The window to show for a pinned model. A limit this provider has actually
    enforced (learned from its own rejection) outranks the catalog, which only
    says what the model can do somewhere."""
    return _context_limit_for(registered_id) or await _openrouter_context_length(real_id)


# Models no catalog lists, in the catalog's shape. Z.ai publishes these figures for the GLM-4.5 family, not for Flash alone (docs.z.ai/guides/llm/glm-4.5, read 2026-12-08). A catalog entry wins once there is one.
_UNLISTED_MODELS = {
    "glm-4.5-flash": {
        "context_length": 131072,
        "architecture": {"input_modalities": ["text"]},
        "supported_parameters": ["tools", "reasoning"],
    },
}


async def _catalog_row(real_id: str) -> dict | None:
    """The OpenRouter catalog entry of a pinned model, whichever provider it is
    pinned from: OpenRouter is the one provider found so far that publishes a
    window and capabilities, and several models of the others are listed there.

    The exact id wins. Otherwise the model name must name exactly one row, since
    vendors are spelled differently (NIM's "deepseek-ai/..." is the catalog's
    "deepseek/..."). Variant names are knowingly NOT normalized away:
    glm-5.3-prime's 1M must never be adopted by glm-5.3-flash.
    """
    try:
        if _openrouter_cache["data"] is None:
            async with httpx.AsyncClient() as client:
                resp = await client.get(OPENROUTER_MODELS_URL, timeout=15)
                resp.raise_for_status()
                _openrouter_cache["data"] = resp.json()
                _openrouter_cache["at"] = time.monotonic()

        rows = [
            row for row in _openrouter_cache["data"].get("data", [])
            if isinstance(row, dict) and isinstance(row.get("id"), str)
        ]
    except Exception:
        return None

    for row in rows:
        if row["id"] == real_id:
            return row

    name = real_id.rsplit("/", 1)[-1]
    named = [row for row in rows if row["id"].rsplit("/", 1)[-1] == name]

    return named[0] if len(named) == 1 else _UNLISTED_MODELS.get(real_id)


async def _openrouter_context_length(real_id: str) -> int | None:
    """The context_length the catalog publishes for a model. A learned value
    (from the relay's overflow path) is weighed against it by the callers."""
    row = await _catalog_row(real_id) or {}
    ctx = row.get("context_length") or (row.get("top_provider") or {}).get("context_length")

    if isinstance(ctx, (int, float)) and ctx > 0:
        return int(ctx)

    return None


async def model_info(request: Request) -> JSONResponse:
    """What is known about each pinned remote model, for the model list. The
    router cannot tell: a remote model has no GGUF to read. A field nobody
    publishes is left out rather than guessed."""
    models: dict[str, dict] = {}

    for provider in PROVIDERS:
        for entry in _read_pinned(provider):
            registered = _registered_id(provider, entry["id"])
            info: dict = {}

            context = await _context_window(registered, entry["id"])
            if context:
                info["context"] = context

            row = await _catalog_row(entry["id"])
            if row:
                inputs = (row.get("architecture") or {}).get("input_modalities")
                if isinstance(inputs, list):
                    info["vision"] = "image" in inputs

                parameters = row.get("supported_parameters")
                if isinstance(parameters, list):
                    info["tools"] = "tools" in parameters
                    info["reasoning"] = "reasoning" in parameters

            # the provider's own listing outranks another provider's catalog
            if provider == "evren":
                text_only = await _evren_text_only(entry["id"], unknown=None)
                if text_only is not None:
                    info["vision"] = not text_only

            if info:
                models[registered] = info

    return JSONResponse({"models": models})


def _parse_token_limit_error(error_body: bytes) -> tuple[int, int] | None:
    """OpenCode Go words an overflow as
    "exceeded model token limit: 262144 (requested: 315279)" - extract
    (limit, requested) so both the downstream-enriched message and the
    learned-limits store use the numbers upstream itself announced, rather
    than copy-pasting them into code that drifts the first time a provider
    changes its window."""
    try:
        parsed = json.loads(error_body)
        msg = str(parsed["error"].get("message", ""))
        m = re.search(r"token limit: (\d+) \(requested: (\d+)\)", msg)
        if m:
            return int(m.group(1)), int(m.group(2))
    except Exception:
        pass
    return None

