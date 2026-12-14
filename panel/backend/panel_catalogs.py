"""Remote model catalogs (OpenRouter, NIM, Z.ai, Evren, OpenCode) and registered-model lookups."""

from __future__ import annotations

import time
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse

from panel_core import (
    EVREN_URL_FILE,
    PROVIDERS,
    SECRET_FILES,
    _evren_base_url,
    _read_pinned,
)


_openrouter_cache: dict = {"data": None, "at": 0.0}


OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models"


OPENROUTER_CACHE_TTL = 300  # OpenRouter's catalog is 300+ entries and barely


# The catalog changes slowly. The browse page polls every 60 s (see OpenRouterPage.svelte) and this cache absorbs repeat loads inside that window.


async def openrouter_models(request: Request) -> JSONResponse:
    """Proxy OpenRouter's public model catalog - no key needed, browser CORS
    would block a direct openrouter.ai fetch from the panel origin anyway."""
    now = time.monotonic()
    force = request.query_params.get("refresh") in ("1", "true")
    if force or _openrouter_cache["data"] is None or now - _openrouter_cache["at"] > OPENROUTER_CACHE_TTL:
        try:
            async with httpx.AsyncClient() as client:
                resp = await client.get(OPENROUTER_MODELS_URL, timeout=15)
                resp.raise_for_status()
                _openrouter_cache["data"] = resp.json()
                _openrouter_cache["at"] = now
        except Exception as exc:
            if _openrouter_cache["data"] is None:
                return JSONResponse({"error": str(exc)[:200]}, status_code=502)
            # serve the stale cache rather than a hard failure
    return JSONResponse(_openrouter_cache["data"])


_nim_cache: dict = {"data": None, "at": 0.0}


NIM_MODELS_URL = "https://integrate.api.nvidia.com/v1/models"


NIM_CACHE_TTL = 300


async def nim_models(request: Request) -> JSONResponse:
    """Proxy NVIDIA NIM's model catalog. Unlike OpenRouter's, this endpoint
    requires the API key - no key means an empty (not error) list, since
    "no key saved yet" is a normal state for this page to render (a bare
    404/502 would just look broken instead of guiding to Secrets)."""
    key_path = SECRET_FILES["nim"]
    if not key_path.exists() or key_path.stat().st_size == 0:
        return JSONResponse({"data": [], "error": "No NVIDIA NIM key saved yet - set one in the Secrets section first."})

    now = time.monotonic()
    force = request.query_params.get("refresh") in ("1", "true")
    if force or _nim_cache["data"] is None or now - _nim_cache["at"] > NIM_CACHE_TTL:
        try:
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(NIM_MODELS_URL, headers={"Authorization": f"Bearer {key}"}, timeout=15)
                resp.raise_for_status()
                _nim_cache["data"] = resp.json()
                _nim_cache["at"] = now
        except Exception as exc:
            if _nim_cache["data"] is None:
                return JSONResponse({"error": str(exc)[:200]}, status_code=502)
            # serve the stale cache rather than a hard failure
    return JSONResponse(_nim_cache["data"])


_zai_cache: dict = {"data": None, "at": 0.0}


ZAI_MODELS_URL = "https://api.z.ai/api/paas/v4/models"


ZAI_CACHE_TTL = 300


_evren_cache: dict = {"data": None, "at": 0.0}


_evren_quota_cache: dict = {"data": None, "at": 0.0}


EVREN_QUOTA_TTL = 20


EVREN_CACHE_TTL = 300


async def evren_quota(request: Request) -> JSONResponse:
    """Evren's daily token quota, read from its own GET /v1/quota.

    The daily figures are account-wide (every model, every key), so they are the
    real allowance rather than a local count. Short cache: the page polls on
    refresh and the figure only moves when a request is made.
    """
    key_path = SECRET_FILES["evren"]

    if not key_path.exists() or key_path.stat().st_size == 0:
        return JSONResponse({"error": PROVIDERS["evren"]["no_key_message"]}, status_code=404)

    if not EVREN_URL_FILE.exists() or not EVREN_URL_FILE.read_text(encoding="utf-8").strip():
        return JSONResponse({"error": "No Evren base URL yet."}, status_code=404)

    now = time.monotonic()
    cached = _evren_quota_cache["data"]

    if cached is not None and now - _evren_quota_cache["at"] < EVREN_QUOTA_TTL:
        return JSONResponse({**cached, "cached": True})

    try:
        key = key_path.read_text(encoding="utf-8").strip()
        async with httpx.AsyncClient() as client:
            resp = await client.get(
                f"{_evren_base_url()}/quota",
                headers={"Authorization": f"Bearer {key}"},
                timeout=15,
            )
            resp.raise_for_status()
            body = resp.json()
    except Exception as exc:
        if cached is not None:
            return JSONResponse({**cached, "cached": True, "stale": True, "error": f"upstream failed, showing last good: {str(exc)[:120]}"})

        return JSONResponse({"error": f"Evren quota unavailable: {str(exc)[:160]}"}, status_code=502)

    out = {
        "kind": "quota",
        "fetched_at": time.time(),
        "daily_limit": int(body.get("daily_limit_tokens") or 0),
        "daily_used": int(body.get("daily_used_tokens") or 0),
        "daily_remaining": int(body.get("daily_remaining_tokens") or 0),
        "daily_reset_at": body.get("daily_reset_at"),
        "window_minutes": body.get("window_minutes"),
        "window_cap": body.get("cap"),
        "window_used": body.get("used_tokens"),
        "concurrency_limit": body.get("concurrency_limit"),
        "concurrent_requests": body.get("concurrent_requests"),
        "cached": False,
    }
    _evren_quota_cache["data"] = out
    _evren_quota_cache["at"] = now

    return JSONResponse(out)


async def evren_models(request: Request) -> JSONResponse:
    """Proxy Evren's catalog from the configured base URL.

    "No key yet" is a normal state, not an error: the page must render before a
    key is pasted, so an empty list plus guidance beats a 500.
    """
    key_path = SECRET_FILES["evren"]

    if not key_path.exists() or key_path.stat().st_size == 0:
        return JSONResponse({"data": [], "error": PROVIDERS["evren"]["no_key_message"]})

    # The built-in default host does not exist: without a user base URL a request gives a DNS error, which looks like a broken server, not a missing setting.
    if not EVREN_URL_FILE.exists() or not EVREN_URL_FILE.read_text(encoding="utf-8").strip():
        return JSONResponse(
            {"data": [], "error": f"No Evren base URL yet - write it (e.g. https://host/v1) to {EVREN_URL_FILE}."}
        )

    now = time.monotonic()

    force = request.query_params.get("refresh") in ("1", "true")
    if force or _evren_cache["data"] is None or now - _evren_cache["at"] > EVREN_CACHE_TTL:
        try:
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(
                    f"{_evren_base_url()}/models",
                    headers={"Authorization": f"Bearer {key}"},
                    timeout=15,
                )
                resp.raise_for_status()
                _evren_cache["data"] = resp.json()
                _evren_cache["at"] = now
        except Exception as exc:
            if _evren_cache["data"] is None:
                return JSONResponse({"error": str(exc)[:200]}, status_code=502)

    return JSONResponse(_evren_cache["data"])


async def zai_models(request: Request) -> JSONResponse:
    """Proxy Z.ai's model catalog. Key required upstream, so "no key yet"
    is a normal state to render - empty list with guidance, not an error,
    same reasoning as nim_models above."""
    key_path = SECRET_FILES["zai"]
    if not key_path.exists() or key_path.stat().st_size == 0:
        return JSONResponse({"data": [], "error": PROVIDERS["zai"]["no_key_message"]})
    now = time.monotonic()
    force = request.query_params.get("refresh") in ("1", "true")
    if force or _zai_cache["data"] is None or now - _zai_cache["at"] > ZAI_CACHE_TTL:
        try:
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(ZAI_MODELS_URL, headers={"Authorization": f"Bearer {key}"}, timeout=15)
                resp.raise_for_status()
                _zai_cache["data"] = resp.json()
                _zai_cache["at"] = now
        except Exception as exc:
            if _zai_cache["data"] is None:
                return JSONResponse({"error": str(exc)[:200]}, status_code=502)
            # serve the stale cache rather than a hard failure
    return JSONResponse(_zai_cache["data"])


_opencode_cache: dict = {"data": None, "at": 0.0}


OPENCODE_MODELS_URL = "https://opencode.ai/zen/go/v1/models"


OPENCODE_CACHE_TTL = 300


async def opencode_models(request: Request) -> JSONResponse:
    """Proxy OpenCode Go's model catalog. Same "no key -> empty list, not
    error" reasoning as nim_models above: not having saved a key yet is a
    normal state for this page, not a broken one."""
    key_path = SECRET_FILES["opencode"]
    if not key_path.exists() or key_path.stat().st_size == 0:
        return JSONResponse({"data": [], "error": "No OpenCode key saved yet - set one in the Secrets section first."})

    now = time.monotonic()
    force = request.query_params.get("refresh") in ("1", "true")
    if force or _opencode_cache["data"] is None or now - _opencode_cache["at"] > OPENCODE_CACHE_TTL:
        try:
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(OPENCODE_MODELS_URL, headers={"Authorization": f"Bearer {key}"}, timeout=15)
                resp.raise_for_status()
                _opencode_cache["data"] = resp.json()
                _opencode_cache["at"] = now
        except Exception as exc:
            if _opencode_cache["data"] is None:
                return JSONResponse({"error": str(exc)[:200]}, status_code=502)
            # serve the stale cache rather than a hard failure
    return JSONResponse(_opencode_cache["data"])


def _registered_id(provider: str, real_id: str) -> str:
    """The id a pinned model is actually registered under in the router -
    must match server-models.cpp's load_remote_model_presets_for() exactly.
    Real provider ids look like "vendor/model" (sometimes more segments),
    but llama.cpp's own normalizeModelName() - used whenever it persists
    which model produced a reply - only preserves an id with EXACTLY one
    slash; two or more collapses to just the last segment, silently
    destroying the provider/router prefix. So every inner "/" gets replaced
    with "__" here, leaving exactly one real slash (after the provider name)."""
    return f"{provider}/" + real_id.replace("/", "__")


def _resolve_registered_model(registered: str) -> tuple[str, str] | None:
    """Reverse of _registered_id(), via the pinned registries rather than
    undoing the "__" encoding textually - real ids can contain underscores
    too, so a straight string-reverse would be ambiguous. Returns
    (provider, real_id)."""
    for provider in PROVIDERS:
        for entry in _read_pinned(provider):
            if _registered_id(provider, entry["id"]) == registered:
                return provider, entry["id"]
    return None


async def _evren_text_only(model: str, unknown: bool | None = False) -> bool | None:
    """True when Evren's catalog says this model takes no images.

    Evren rejects the WHOLE request with feature_not_enabled when any message
    carries an image_url part and the model is text-only (glm-5.3). A chat that
    ever contained a screenshot - even one from many turns ago, or from a
    different model - would then fail on every later send. Unknown stays False:
    the catalog is a hint, and a wrong "text-only" would silently drop images
    a vision model could have read.
    """
    key_path = SECRET_FILES["evren"]
    now = time.monotonic()

    if _evren_cache["data"] is None or now - _evren_cache["at"] > EVREN_CACHE_TTL:
        try:
            key = key_path.read_text(encoding="utf-8").strip()
            async with httpx.AsyncClient() as client:
                resp = await client.get(
                    f"{_evren_base_url()}/models",
                    headers={"Authorization": f"Bearer {key}"},
                    timeout=10,
                )
                resp.raise_for_status()
                _evren_cache["data"] = resp.json()
                _evren_cache["at"] = now
        except Exception:
            return unknown

    for entry in (_evren_cache["data"] or {}).get("data", []):
        if isinstance(entry, dict) and entry.get("id") == model:
            modalities = entry.get("modalities")
            vision = (entry.get("capabilities") or {}).get("vision")

            if isinstance(modalities, list):
                return "image" not in modalities and vision is not True

            return vision is False

    return unknown

