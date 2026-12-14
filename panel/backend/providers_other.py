"""The further remote providers the panel catalogs.

server.py's PROVIDERS table holds the four providers this panel is *wired into*:
OpenCode, OpenRouter, NVIDIA NIM and Z.ai each have their own page, their own
fetcher, and (for three of them) a line in llama.cpp's
load_remote_model_presets(). This module is the other side of that: the nine the
"Other Models" page catalogs - Claude, ChatGPT, Gemini, Muse, Grok, MiMo, Qwen,
Kimi and DeepSeek - where one table, one model-list handler and one page stand in
for nine near-copies.

What the nine share is exactly what a page needs: an endpoint answering
GET /models in some dialect, a key file on disk, and a pin list. What differs is
small and data-shaped, so it lives in OTHER_PROVIDERS rather than in branches:
which header carries the key (most take `Authorization: Bearer`, Anthropic takes
`x-api-key` plus a version header, Xiaomi's MiMo takes `api-key`), whether the
vendor paginates its catalog (Anthropic does, 20 per page), and whether it
publishes a balance at all (two do).

Two things this module deliberately does not claim:

* **That a pin here reaches the chat model dropdown.** It does not. llama.cpp
  registers a remote provider only if server-models.cpp carries a line for that
  provider's pinned-models file, and it carries four. A pin is recorded in the
  panel and published for the router; the pages say precisely that, and
  `relay_ready` below is what drives the wording. Claude is `False` for a
  stronger reason than the other eight: its API is Messages-shaped
  (/v1/messages), so no llama.cpp line could serve it without an outbound
  translation layer that does not exist here.
* **That every vendor publishes a usage figure.** Two do - DeepSeek and
  Kimi/Moonshot both answer an account balance. For the rest the honest answer
  is "none", returned as `kind: "none"` with the reason, never a row of zeros
  that reads as "measured, and you used nothing".

`build_routes()` returns Starlette routes for server.py to splice in *after* its
literal /api/*/models routes (declaration order is what keeps those four
winning); this module never imports the app.
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

import config

# Where a key lives. server.py builds SECRET_FILES for these nine from key_path(), so the path has one definition. A key dropped in by hand is read on the next request, no restart.
SECRETS_DIR = config.SECRETS_DIR

_HEADERS = {"User-Agent": "llama-cpp-integrations-panel/1.0", "Accept": "application/json"}
_MODELS_TTL = 300.0
_BALANCE_TTL = 60.0

# label/vendor are what the page shows; note is one line for the row's tooltip;
# usage_note is what the usage panel states when there is no figure to show.
OTHER_PROVIDERS: dict[str, dict[str, Any]] = {
    "claude": {
        "label": "Claude",
        "vendor": "Anthropic",
        "key_env": "ANTHROPIC_API_KEY",
        "note": "Anthropic's API - Messages-shaped, so its catalog is reachable but its chat endpoint is not OpenAI-shaped.",
        "models_url": "https://api.anthropic.com/v1/models",
        "models_auth": "x-api-key",
        # Required by the API; without it /v1/models answers 400 rather than 401,
        # which reads like a broken key.
        "models_headers": {"anthropic-version": "2023-06-01"},
        # Paginated, 20 per page by default: without this the page would show a
        # fifth of the catalog and read as a vendor with five models.
        "models_params": {"limit": "1000"},
        "chat_url": "https://api.anthropic.com/v1/messages",
        "relay_ready": False,
        "relay_note": (
            "Anthropic's API is Messages-shaped (/v1/messages with content blocks), "
            "so unlike the other eight nothing here could relay it without a "
            "translation layer."
        ),
        "usage_note": "Anthropic publishes no usage, spend or balance figure through its API.",
    },
    "chatgpt": {
        "label": "ChatGPT",
        "vendor": "OpenAI",
        "key_env": "OPENAI_API_KEY",
        "note": "OpenAI's own API - the models behind ChatGPT, under their API ids.",
        "models_url": "https://api.openai.com/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.openai.com/v1/chat/completions",
        "relay_ready": True,
        "usage_note": (
            "OpenAI publishes spend and usage only through the organization endpoints, "
            "which need a separate admin-scoped key (api.usage.read) that cannot do "
            "inference - so a figure here would mean a second credential, and is not shown."
        ),
    },
    "gemini": {
        "label": "Gemini",
        "vendor": "Google",
        "key_env": "GEMINI_API_KEY",
        "note": "Gemini through Google's OpenAI-compatibility shim, so the catalog and the chat path are OpenAI-shaped.",
        "models_url": "https://generativelanguage.googleapis.com/v1beta/openai/models",
        "models_auth": "bearer",
        "chat_url": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        "relay_ready": True,
        "usage_note": "Google publishes no usage, spend or balance figure through the Gemini API.",
    },
    "muse": {
        "label": "Muse",
        "vendor": "Meta (Model API)",
        "key_env": "MODEL_API_KEY",
        "note": "Meta's Model API - bearer key, and it also speaks the Anthropic Messages wire format.",
        "models_url": "https://api.meta.ai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.meta.ai/v1/chat/completions",
        "relay_ready": True,
        "usage_note": "Meta publishes no usage, spend or balance figure through the Model API.",
    },
    "grok": {
        "label": "Grok",
        "vendor": "xAI",
        "key_env": "XAI_API_KEY",
        "note": "xAI's inference API.",
        "models_url": "https://api.x.ai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.x.ai/v1/chat/completions",
        "relay_ready": True,
        "usage_note": (
            "xAI publishes no usage or balance figure through its inference API; credit "
            "and team figures live on a different host (management-api.x.ai) with its own key."
        ),
    },
    "mimo": {
        "label": "MiMo",
        "vendor": "Xiaomi",
        "key_env": "MIMO_API_KEY",
        "note": "Xiaomi's MiMo API; its catalog lists speech ids (tts/asr) beside the chat models.",
        # The one non-Bearer scheme besides Anthropic's: MiMo reads the key from
        # an `api-key` header and ignores Authorization entirely.
        "models_auth": "api-key",
        "models_url": "https://api.xiaomimimo.com/v1/models",
        "chat_url": "https://api.xiaomimimo.com/v1/chat/completions",
        "relay_ready": True,
        "usage_note": (
            "Xiaomi publishes no usage or balance figure through the MiMo API. "
            "Token-Plan accounts answer on a different host (token-plan-*.xiaomimimo.com)."
        ),
    },
    "qwen": {
        "label": "Qwen",
        "vendor": "Alibaba (DashScope)",
        "key_env": "DASHSCOPE_API_KEY",
        "note": "DashScope's OpenAI-compatible endpoint - international keys work here, mainland ones do not.",
        "models_url": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        "relay_ready": True,
        # Region-bound keys are the most common failure here, so the note names it.
        "usage_note": (
            "Alibaba publishes no usage or balance figure through the DashScope API. "
            "A key from the wrong region answers 401 invalid_api_key rather than anything about usage."
        ),
    },
    "kimi": {
        "label": "Kimi",
        "vendor": "Moonshot AI",
        "key_env": "MOONSHOT_API_KEY",
        "note": "Moonshot's platform API - one of the two vendors here that publish a real account balance.",
        "models_url": "https://api.moonshot.ai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.moonshot.ai/v1/chat/completions",
        "relay_ready": True,
        "balance": "moonshot",
        "usage_note": "Moonshot's account balance, read live from /v1/users/me/balance.",
    },
    "deepseek": {
        "label": "DeepSeek",
        "vendor": "DeepSeek",
        "key_env": "DEEPSEEK_API_KEY",
        "note": "DeepSeek's platform API - one of the two vendors here that publish a real account balance.",
        "models_url": "https://api.deepseek.com/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.deepseek.com/v1/chat/completions",
        "relay_ready": True,
        "balance": "deepseek",
        "usage_note": "DeepSeek's account balance, read live from /user/balance (a chat call over a zero balance answers HTTP 402).",
    },
    "groq": {
        "label": "Groq",
        "vendor": "Groq",
        "key_env": "GROQ_API_KEY",
        "note": "Fast open-weight models; the free tier has a small tokens-per-minute limit.",
        "models_url": "https://api.groq.com/openai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.groq.com/openai/v1/chat/completions",
        "relay_ready": True,
        "chat_ready": True,  # server-models.cpp reads this provider's pins
        "usage_note": "Groq publishes no balance figure through its inference API.",
    },
    "sambanova": {
        "label": "SambaNova",
        "vendor": "SambaNova Cloud",
        "key_env": "SAMBANOVA_API_KEY",
        "note": "Fast open-weight models; the free tier allows few requests per day.",
        "models_url": "https://api.sambanova.ai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.sambanova.ai/v1/chat/completions",
        "relay_ready": True,
        "chat_ready": True,  # server-models.cpp reads this provider's pins
        "usage_note": "SambaNova publishes no balance figure through its inference API.",
    },
    "cerebras": {
        "label": "Cerebras",
        "vendor": "Cerebras",
        "key_env": "CEREBRAS_API_KEY",
        "note": "Very fast open-weight models; paid, with a time-limited trial credit.",
        "models_url": "https://api.cerebras.ai/v1/models",
        "models_auth": "bearer",
        "chat_url": "https://api.cerebras.ai/v1/chat/completions",
        "relay_ready": True,
        "chat_ready": True,  # server-models.cpp reads this provider's pins
        "usage_note": "Cerebras publishes no balance figure through its inference API.",
    },
}


# paths and table lookups

def key_path(provider: str) -> Path:
    return SECRETS_DIR / f"{provider}.key"


def pinned_path(provider: str) -> Path:
    """Same `<provider>-pinned-models.json` naming the four wired providers use,
    in the same directory: _sync_pins_to_serve() copies these to serve by
    basename, and llama.cpp would look them up there too."""
    return SECRETS_DIR / f"{provider}-pinned-models.json"


def no_key_message(provider: str) -> str:
    return f"No {OTHER_PROVIDERS[provider]['label']} key saved yet - set one on this provider's page first."


def usage_note(provider: str) -> str:
    cfg = OTHER_PROVIDERS[provider]
    return cfg.get("usage_note") or f"{cfg['label']} publishes no usage figure through its API."


def _read_key(provider: str) -> str:
    """The key, or "" - a missing or unreadable file is "not set", never an error."""
    path = key_path(provider)
    try:
        if path.exists() and path.stat().st_size > 0:
            return path.read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return ""


def has_key(provider: str) -> bool:
    return bool(_read_key(provider))


# model catalogs

# One entry per provider, in memory like the four bespoke fetchers (see _openrouter_cache in server.py). A restart is rare, so persisting it would only add a stale file.
_models_cache: dict[str, dict[str, Any]] = {}
_balance_cache: dict[str, dict[str, Any]] = {}


def catalog_ids(provider: str) -> set[str] | None:
    """Ids from an already-warm cache, or None.

    None means "cannot check" - never "empty" - the same contract as server.py's
    _nim_catalog_ids(). Deliberately no on-demand fetch: a pin is added by hand
    and must not block on a vendor round-trip, and with no key saved there is
    nothing to fetch with anyway.
    """
    hit = _models_cache.get(provider)
    if not hit:
        return None
    ids = {
        str(row.get("id"))
        for row in (hit["data"].get("data") or [])
        if isinstance(row, dict) and row.get("id")
    }
    return ids or None


def _auth_headers(cfg: dict[str, Any], key: str) -> dict[str, str]:
    auth = cfg.get("models_auth", "bearer")
    headers = {**_HEADERS, **(cfg.get("models_headers") or {})}
    if auth == "x-api-key":
        headers["x-api-key"] = key
    elif auth == "api-key":
        headers["api-key"] = key
    else:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def _model_row(entry: dict[str, Any]) -> dict[str, Any] | None:
    """Trim one upstream model object to what the page renders.

    Only the id is assumed: every one of these catalogues is OpenAI-shaped
    because that is the dialect they document, but the optional fields are
    optional in practice (OpenAI itself publishes no context length, Anthropic
    publishes max_input_tokens rather than context_length), so each is read
    defensively and left out rather than defaulted to a fake zero.
    """
    model_id = str(entry.get("id") or "").strip()
    if not model_id:
        return None

    name = entry.get("display_name") or entry.get("name")
    context = None
    for field in ("max_input_tokens", "context_length", "context_window", "max_context_length"):
        value = entry.get(field)
        if isinstance(value, int) and value > 0:
            context = value
            break

    row: dict[str, Any] = {"id": model_id}
    if isinstance(name, str) and name.strip() and name.strip() != model_id:
        row["name"] = name.strip()
    if context:
        row["context"] = context
    owner = entry.get("owned_by")
    if isinstance(owner, str) and owner.strip():
        row["owner"] = owner.strip()
    return row


def _catalog_rows(body: Any) -> list[dict[str, Any]]:
    """Pull the model list out of whatever shape the vendor answered with.

    `data` is the OpenAI dialect all nine document; a bare list and `models`
    (Google's native spelling) are accepted because a shim that changes shape
    should degrade to an empty page rather than a 500.
    """
    if isinstance(body, dict):
        entries = body.get("data")
        if not isinstance(entries, list):
            entries = body.get("models")
    else:
        entries = body
    if not isinstance(entries, list):
        return []
    rows = (_model_row(e) for e in entries if isinstance(e, dict))
    return [row for row in rows if row]


# balances (the two vendors that publish one)

async def _deepseek_balance(key: str) -> dict[str, Any]:
    """GET /user/balance -> balance_infos[].total_balance, per currency.

    total_balance arrives as a *string* ("12.34"), not a number, so it is parsed
    rather than passed through - a page rendering it raw would show a quoted
    string next to real figures.
    """
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            "https://api.deepseek.com/user/balance",
            headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
            timeout=15,
        )
        resp.raise_for_status()
        body = resp.json()

    balances = []
    for info in body.get("balance_infos") or []:
        if not isinstance(info, dict):
            continue
        try:
            amount = float(info.get("total_balance"))
        except (TypeError, ValueError):
            continue
        balances.append({"currency": str(info.get("currency") or "?"), "amount": amount})

    return {"balances": balances, "available": bool(body.get("is_available"))}


async def _moonshot_balance(key: str) -> dict[str, Any]:
    """GET /v1/users/me/balance -> data.available_balance (USD on api.moonshot.ai).

    Moonshot answers HTTP 200 even for a failed call - the real signal is
    `status: false` with a non-zero `code` and no `data` object - so the body is
    inspected instead of trusting raise_for_status().
    """
    async with httpx.AsyncClient() as client:
        resp = await client.get(
            "https://api.moonshot.ai/v1/users/me/balance",
            headers={"Authorization": f"Bearer {key}", "Accept": "application/json"},
            timeout=15,
        )
        resp.raise_for_status()
        body = resp.json()

    data = body.get("data")
    if body.get("status") is False or body.get("code") not in (None, 0) or not isinstance(data, dict):
        detail = body.get("message") or body.get("error") or "no balance in the response"
        raise RuntimeError(str(detail)[:120])

    try:
        amount = float(data.get("available_balance"))
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"available_balance was not a number: {data.get('available_balance')!r}") from exc

    return {"balances": [{"currency": "USD", "amount": amount}], "available": None}


_BALANCE_FETCHERS = {
    "deepseek": _deepseek_balance,
    "moonshot": _moonshot_balance,
}


def _primary_balance(balances: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The one figure a row can show: USD when the vendor reports several
    currencies (DeepSeek reports CNY and USD), otherwise the first."""
    if not balances:
        return None
    for entry in balances:
        if entry["currency"].upper() == "USD":
            return entry
    return balances[0]


# routes

async def provider_models(request: Request) -> JSONResponse:
    """One provider's model catalog - the generic stand-in for the four
    bespoke fetchers (openrouter_models, nim_models, zai_models,
    opencode_models), which stay as they are: each has a quirk (OpenRouter's
    keyless public catalog, OpenCode's session headers) that a shared handler
    would only flatten.

    The status codes match those four exactly, because the pages read them the
    same way: a provider with no key answers **200** with an empty list and
    `error` set to the guidance message, not a 4xx - the pages only surface
    `body.error` when the list is empty, so a 4xx would render as a red broken
    badge instead of "set your key".
    """
    provider = request.path_params.get("provider", "")
    cfg = OTHER_PROVIDERS.get(provider)
    if cfg is None:
        return JSONResponse({"error": "unknown provider"}, status_code=404)

    cached = _models_cache.get(provider)
    now = time.monotonic()
    if cached and not request.query_params.get("refresh"):
        if now - cached["at"] < _MODELS_TTL:
            return JSONResponse(cached["data"])

    key = _read_key(provider)
    if not key:
        return JSONResponse({"data": [], "error": no_key_message(provider)})

    try:
        async with httpx.AsyncClient(follow_redirects=True) as client:
            resp = await client.get(
                cfg["models_url"],
                headers=_auth_headers(cfg, key),
                params=cfg.get("models_params") or None,
                timeout=20,
            )
            resp.raise_for_status()
            body = resp.json()
    except Exception as exc:
        if cached:
            # Stale beats broken, as on the HF page: an outage upstream should
            # not blank a page that had a real answer a moment ago.
            return JSONResponse({**cached["data"], "stale": True})
        return JSONResponse(
            {"error": f"{cfg['label']} model list failed: {str(exc)[:200]}"}, status_code=502
        )

    rows = _catalog_rows(body)
    if not rows:
        if cached:
            return JSONResponse({**cached["data"], "stale": True})
        return JSONResponse(
            {"error": f"{cfg['label']} answered with no models - the key may not be entitled to any."},
            status_code=502,
        )

    data = {"data": rows}
    _models_cache[provider] = {"data": data, "at": now}
    return JSONResponse(data)


async def provider_balance(request: Request) -> JSONResponse:
    """The account balance for the two vendors that publish one, and an honest
    `kind: "none"` with the reason for the other seven.

    Never an error status for the no-figure case: nothing is broken there, and a
    red badge would say otherwise. A failed *live* read is the same shape, with
    the reason being the failure - the panel's rule for auxiliary figures is to
    say what could not be read rather than to shout.
    """
    provider = request.path_params.get("provider", "")
    cfg = OTHER_PROVIDERS.get(provider)
    if cfg is None:
        return JSONResponse({"error": "unknown provider"}, status_code=404)

    fetcher = _BALANCE_FETCHERS.get(cfg.get("balance") or "")
    if fetcher is None:
        return JSONResponse({"kind": "none", "why": usage_note(provider)})

    key = _read_key(provider)
    if not key:
        return JSONResponse({"kind": "none", "why": no_key_message(provider)})

    cached = _balance_cache.get(provider)
    now = time.monotonic()
    if cached and now - cached["at"] < _BALANCE_TTL:
        return JSONResponse(cached["data"])

    try:
        result = await fetcher(key)
    except Exception as exc:
        return JSONResponse({"kind": "none", "why": f"could not read the balance: {str(exc)[:160]}"})

    # `primary` is the one figure a section row can show on one line. Which currency to pick is the vendor's data shape, so it is chosen here, not in the Svelte row.
    data = {
        "kind": "balance",
        "note": cfg["usage_note"],
        **result,
        "primary": _primary_balance(result.get("balances") or []),
    }
    _balance_cache[provider] = {"data": data, "at": now}
    return JSONResponse(data)


async def providers_index(request: Request) -> JSONResponse:
    """The nine, as data: the Other Models page renders from this instead of
    carrying a tenth hardcoded label/note list, and `has_key` comes from the
    key files themselves rather than from a second fetch of /api/secrets (which
    deliberately covers only the four wired providers, so that the panel's own
    "N of M keys" row keeps meaning what it means).

    Scope is the nine on purpose: the four wired providers have their own table
    in server.py and their own pages, and folding them in here would mean moving
    their labels out of ProvidersPage.svelte for no gain.
    """
    providers = []
    for provider, cfg in OTHER_PROVIDERS.items():
        providers.append(
            {
                "id": provider,
                "label": cfg["label"],
                "vendor": cfg["vendor"],
                "group": "other",
                "note": cfg["note"],
                "has_key": has_key(provider),
                "key_env": cfg["key_env"],
                "models_url": cfg["models_url"],
                "relay_ready": bool(cfg.get("relay_ready")),
                "chat_ready": bool(cfg.get("chat_ready")),
                "relay_note": cfg.get("relay_note", ""),
                "usage_kind": "balance" if cfg.get("balance") else "none",
                "usage_note": usage_note(provider),
            }
        )
    return JSONResponse({"providers": providers})


def build_routes() -> list[Route]:
    """Starlette routes for server.py to splice in after its literal
    /api/*/models routes. Order matters and is the caller's job: Starlette
    matches in declaration order, so /api/{provider}/models must come after the
    four literal ones or it would swallow them."""
    return [
        Route("/api/providers", providers_index, methods=["GET"]),
        Route("/api/{provider}/models", provider_models, methods=["GET"]),
        Route("/api/{provider}/balance", provider_balance, methods=["GET"]),
    ]
