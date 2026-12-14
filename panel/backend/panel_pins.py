"""Pinned models per provider, mirrored to a second llama.cpp host when configured."""

from __future__ import annotations

import asyncio
import shlex
import subprocess
import time
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse
import providers_other  # noqa: E402

from panel_catalogs import (
    NIM_MODELS_URL,
    OPENROUTER_MODELS_URL,
    _nim_cache,
    _openrouter_cache,
)
from panel_core import (
    LLAMA_URL,
    PROVIDERS,
    SECRET_FILES,
    SERVE_HOST,
    SERVE_LLAMA_URL,
    SERVE_PINS_DIR,
    _read_pinned,
    _write_pinned,
)


def _sync_pins_to_serve() -> None:
    """Best-effort: blockingly mirror every pinned-model file that exists to
    the second host's LLAMA_REMOTE_MODELS_DIR so its router can register the same pins.
    Creates the directory first; any failure is swallowed - pinning on this host
    must never block on a ssh that may not exist (e.g. publish-key-less
    circles). No SERVE_HOST means there is no second host: skip entirely."""
    if not SERVE_HOST:
        return
    try:
        subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", SERVE_HOST,
             f"mkdir -p {shlex.quote(str(SERVE_PINS_DIR))}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20,
        )
        for cfg in PROVIDERS.values():
            pinned = cfg["pinned_file"]
            # Existing files only: with thirteen providers this loop would spawn nine doomed scp calls per pin/unpin, and pinned_add awaits it.
            if not pinned.exists():
                continue
            subprocess.run(
                ["scp", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                 str(pinned), f"{SERVE_HOST}:{SERVE_PINS_DIR}/"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=20,
            )
    except Exception:
        pass


async def _reload_router() -> None:
    """Best-effort: ask the router(s) to re-read their model sources (including
    this pinned file) without a full restart. Fine to fail silently - a
    `systemctl --user restart llama-server` is always the guaranteed
    fallback, same as every other change to this project."""

    async def poke(url: str) -> None:
        try:
            async with httpx.AsyncClient() as client:
                await client.get(f"{url}/models", params={"reload": "true"}, timeout=10)
        except Exception:
            pass

    targets = [LLAMA_URL]
    if SERVE_LLAMA_URL:
        targets.append(SERVE_LLAMA_URL)
    await asyncio.gather(*(poke(url) for url in targets))


async def _publish_pin_change() -> None:
    """Mirror pins to serve (blocking, in a worker thread - a couple of scp
    round-trips must not stall the event loop) then reload both routers."""
    await asyncio.to_thread(_sync_pins_to_serve)
    await _reload_router()


def _provider_or_404(request: Request) -> str | None:
    provider = request.path_params.get("provider", "")
    return provider if provider in PROVIDERS else None


async def _openrouter_catalog_ids() -> set[str] | None:
    """The set of currently-live OpenRouter model ids, from the same cache
    openrouter_models() already fills. Returns None rather than raising when
    the catalog cannot be fetched - a pin add must never hang or hard-fail on
    this, so the caller treats None as "validation not possible, allow it".
    On an empty/very-fresh cache the browse page's own fetch wouldn't have
    happened yet, so one cheap on-demand request makes the check available
    at all times instead of only right after someone opened the browse page."""
    try:
        if _openrouter_cache["data"] is None:
            async with httpx.AsyncClient() as client:
                resp = await client.get(OPENROUTER_MODELS_URL, timeout=15)
                resp.raise_for_status()
                _openrouter_cache["data"] = resp.json()
                _openrouter_cache["at"] = time.monotonic()
        rows = _openrouter_cache["data"].get("data", [])
        return {m["id"] for m in rows if isinstance(m, dict) and m.get("id")}
    except Exception:
        return None


async def _nim_catalog_ids() -> set[str] | None:
    """NIM's live model ids, from the same cache nim_models() fills. NVIDIA
    retires models on a schedule and then answers HTTP 410 Gone forever after
    (nvidia/nemotron-3-nano-30b-a3b went that way on 2026-09-01 while still
    pinned here), so membership in this list is what separates a usable pin
    from a guaranteed 410. None means "could not check", never "empty"."""
    try:
        if _nim_cache["data"] is None:
            key_path = SECRET_FILES["nim"]
            if not key_path.exists() or key_path.stat().st_size == 0:
                return None  # no key saved: cannot check, same as unreachable
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(
                    NIM_MODELS_URL, headers={"Authorization": f"Bearer {key}"}, timeout=15
                )
                resp.raise_for_status()
                _nim_cache["data"] = resp.json()
                _nim_cache["at"] = time.monotonic()
        rows = _nim_cache["data"].get("data", [])
        return {m["id"] for m in rows if isinstance(m, dict) and m.get("id")}
    except Exception:
        return None


def _split_id_suffix(model_id: str) -> tuple[str, str]:
    """("z-ai/glm-5.2:free") -> ("z-ai/glm-5.2", ":free"); an id with no
    suffix keeps the whole string and an empty suffix."""
    if ":" not in model_id:
        return model_id, ""
    base, suffix = model_id.split(":", 1)
    return base, f":{suffix}"


async def _validate_pin_request(provider: str, model_id: str) -> tuple[bool, str]:
    """Reject a pin we already know is uncallable, warn on one that merely
    looks risky. Returns (allowed, message). Deliberately NOT the strictest
    possible check: ids with a ":free"/":batch"-style suffix are real and
    usable even when they have no row of their own in the catalog (see
    OpenRouterPage.svelte's manual-id input), so anything that cannot be
    confirmed for sure is allowed rather than blocked - this exists to stop
    the exact class of stale pin that accumulated (z-ai/glm-5.2:free,
    z-ai/glm-5.3-flash:batch), not to police ids that might be wrong."""
    base, suffix = _split_id_suffix(model_id)

    # Batch-only models always answer 404 "only available through the Batch API" on chat/completions, so no retry helps. This is the one hard reject.
    if suffix == ":batch":
        return False, (
            f"{model_id} is only reachable via OpenRouter's Batch API (/api/beta/batches) "
            "and can never answer a chat request. Pin the non-batch id instead."
        )

    if provider == "openrouter":
        known = await _openrouter_catalog_ids()
        if known is None:
            pass  # catalog unreachable - skip validation rather than block a real pin
        elif model_id not in known and base not in known:
            return False, (
                f"{model_id!r} is not in OpenRouter's current model catalog (checked "
                f"{len(known)} ids). OpenRouter's own error for it would be HTTP 404."
            )
        elif suffix and model_id not in known:
            # The base is live but this suffixed id has no catalog row. Some suffixed ids are unlisted aliases, so it cannot hard-reject, but it is also the shape of the stale pin that failed on every call (z-ai/glm-5.2:free answered 404 "unavailable for free" while the paid base stayed live).
            # So allow it with a warning that says this.
            return True, (
                f"Pinned, but {model_id} is not itself listed in OpenRouter's "
                f"catalog - only the base id {base} is. Suffix ids in this shape "
                "are sometimes live aliases and sometimes stale ones "
                "(z-ai/glm-5.2:free was exactly this and 404s on every chat "
                "request). Send one small test message on it before relying on it."
            )

    if provider == "nim":
        known = await _nim_catalog_ids()
        if known is not None and model_id not in known:
            return False, (
                f"{model_id!r} is not in NVIDIA's current NIM catalog (checked {len(known)} "
                "ids). NIM answers HTTP 410 Gone for retired models - that is how "
                "nvidia/nemotron-3-nano-30b-a3b became uncallable on 2026-09-01."
            )
        return True, ""

    if provider in providers_other.OTHER_PROVIDERS:
        # Only a warm catalog can reject. With no key or an unopened page nothing was fetched, and "cannot check" must not become "not allowed" (same contract as the NIM arm above).
        known = providers_other.catalog_ids(provider)
        if known is not None and model_id not in known:
            label = providers_other.OTHER_PROVIDERS[provider]["label"]
            return False, (
                f"{model_id!r} is not in {label}'s current model catalog (checked "
                f"{len(known)} ids)."
            )
        return True, ""

    if suffix == ":free":
        return True, (
            "Pinned. Free-tier models on OpenRouter are shared upstream capacity: "
            "expect intermittent 429 (rate-limited upstream) and 502/503 "
            "(provider overloaded) responses, especially on large models."
        )
    return True, ""


async def pinned_list(request: Request) -> JSONResponse:
    provider = _provider_or_404(request)
    if provider is None:
        return JSONResponse({"error": "unknown provider"}, status_code=404)
    return JSONResponse(_read_pinned(provider))


async def pinned_add(request: Request) -> JSONResponse:
    provider = _provider_or_404(request)
    if provider is None:
        return JSONResponse({"error": "unknown provider"}, status_code=404)
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    model_id = str(body.get("id", "")).strip()
    if not model_id:
        return JSONResponse({"error": "id is required"}, status_code=400)
    name = str(body.get("name", "")).strip() or model_id

    allowed, note = await _validate_pin_request(provider, model_id)
    if not allowed:
        return JSONResponse({"error": note}, status_code=400)

    entries = _read_pinned(provider)
    if not any(e["id"] == model_id for e in entries):
        entries.append({"id": model_id, "name": name})
        _write_pinned(provider, entries)
    await _publish_pin_change()
    result: dict = {"pinned": entries}
    if note:
        result["warning"] = note
    return JSONResponse(result)


async def pinned_remove(request: Request) -> JSONResponse:
    provider = _provider_or_404(request)
    if provider is None:
        return JSONResponse({"error": "unknown provider"}, status_code=404)
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    model_id = str(body.get("id", "")).strip()
    entries = [e for e in _read_pinned(provider) if e["id"] != model_id]
    _write_pinned(provider, entries)
    await _publish_pin_change()
    return JSONResponse({"pinned": entries})

