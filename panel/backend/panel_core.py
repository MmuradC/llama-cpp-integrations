"""Shared base of the panel backend: configuration aliases, the optional RAG loader,
provider and secret tables, the small JSON cache and the pin-file readers."""

from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path
from starlette.responses import JSONResponse
import config  # noqa: E402
import providers_other  # noqa: E402
import auth_guard



# rag_core.py is optional (needs numpy). Load it lazily in _rag(); RAG routes answer 503 instead of failing at import, which under systemd is a restart loop.
_rag_module = None


_rag_reason = None


def _rag():
    """(module, None) on success, (None, reason) when RAG is unavailable."""
    global _rag_module, _rag_reason
    if _rag_module is not None:
        return _rag_module, None
    if _rag_reason is not None:
        return None, _rag_reason
    try:
        rag_dir = str(config.RAG_CORE_PATH)
        if rag_dir not in sys.path:
            sys.path.insert(0, rag_dir)
        import rag_core  # noqa: E402

        _rag_module = rag_core
        return _rag_module, None
    except Exception as exc:  # missing module, missing numpy, bad install
        _rag_reason = f"RAG is not available: {exc}"
        return None, _rag_reason


def _chmod_600(path: Path) -> None:
    """Best-effort owner-only permissions; a no-op where POSIX modes do not
    exist (Windows), never fatal for cache/state files."""
    try:
        path.chmod(stat.S_IRUSR | stat.S_IWUSR)
    except (OSError, AttributeError):
        pass


def _rag_unavailable(reason: str) -> JSONResponse:
    return JSONResponse(
        {"error": "RAG is not available in this installation", "reason": reason},
        status_code=503,
    )


HOST = config.PANEL_HOST


PORT = config.PANEL_PORT


BRIDGE_URL = config.MCP_BRIDGE_URL


LLAMA_URL = config.LLAMA_SERVER_URL


SD_URL = config.SD_SERVER_URL


# A second llama.cpp host serving the same UI. Every pin/unpin is mirrored over BatchMode ssh and both routers reload. Empty (default) stays local.
SERVE_HOST = config.SERVE_HOST


SERVE_PINS_DIR = config.SERVE_PINS_DIR


SERVE_LLAMA_URL = config.SERVE_LLAMA_URL


auth_guard.install_llama_key(LLAMA_URL, SERVE_LLAMA_URL)


ALLOW_ORIGINS = config.ALLOW_ORIGINS


# Must list every server in MCP/llama-mcp-servers.json, or the bridge looks healthy while the rest are ignored.
SERVER_NAMES = ["filesystem", "files", "git", "fetch", "search", "markitdown", "pandoc", "imagegen", "nim", "openrouter", "opencode", "rag", "vision", "browser"]


# Where the Secrets section writes API keys, for servers that read *_API_KEY_FILE. Fixed filenames only: the endpoint picks from this map, never takes a path.
# Paths match each server's *_API_KEY_FILE. This process has normal user filesystem access, so no MCP sandbox root is needed.
# Evren's base URL is a user setting; the default applies only if ~/.config/mcp-secrets/evren.url is missing.
EVREN_URL_FILE = config.SECRETS_DIR / "evren.url"


def _evren_base_url() -> str:
    try:
        if EVREN_URL_FILE.exists():
            value = EVREN_URL_FILE.read_text(encoding="utf-8").strip()

            if value:
                return value.rstrip("/")
    except OSError:
        pass

    return "https://api.evren.ai/v1"


EVREN_BASE_URL = _evren_base_url()


SECRET_FILES = {
    "openrouter": config.SECRETS_DIR / "openrouter.key",
    "nim": config.NIM_KEY_FILE,
    "opencode": config.SECRETS_DIR / "opencode.key",
    "zai": config.SECRETS_DIR / "zai.key",
    "evren": config.SECRETS_DIR / "evren.key",
}


def _secret_value(name: str) -> str:
    """Read one provider key from disk. Same map as the save endpoint above,
    so a key written through the UI is immediately readable here - no second
    source of truth for where a secret lives."""
    try:
        return SECRET_FILES[name].read_text(encoding="utf-8").strip()
    except Exception:
        return ""


# ---------- tiny JSON cache (live third-party reads) ----------

# The panel polls every few seconds. Proxy endpoints cache their last good payload, one small file each; a stale payload beats a blank row, and the reader flags it.


def _read_json_cache(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_json_cache(path: Path, data: dict) -> None:
    """Best-effort, atomic: a cache that fails to write must never break the
    request that produced the fresh value."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


# Live OpenCode Go plan allowance: GET /usage on the Go endpoint returns three windows (5h, weekly, monthly) with percent used and resetsAt. Verified 2026-10-02.
OPENCODE_GO_BASE = "https://opencode.ai/zen/go/v1"


OPENCODE_PLAN_CACHE_FILE = config.STATE_DIR / "opencode-plan-usage.json"


OPENCODE_PLAN_TTL_S = 60


# Cloudflare in front of opencode.ai rejects the default urllib UA. Use a real UA plus the session header to avoid the 403 and the MissingSessionID 400.
OPENCODE_USER_AGENT = "opencode/1.0 (+panel-backend)"


# Every remote provider a model can be pinned from. The router (load_remote_model_presets() in server-models.cpp) reads each pinned_file at startup and registers one static model per pin,
# id "{provider}/{sanitized real id}", pointing back at this backend's port. A new provider here is the whole frontend half; the C++ half is one more file path.
PROVIDERS = {
    "openrouter": {
        "chat_url": "https://openrouter.ai/api/v1/chat/completions",
        "key_file": SECRET_FILES["openrouter"],
        "pinned_file": config.STATE_DIR / "openrouter-pinned-models.json",
        "no_key_message": "No OpenRouter key saved yet - set one in the Secrets section first.",
        "group": "core",
    },
    "nim": {
        "chat_url": "https://integrate.api.nvidia.com/v1/chat/completions",
        "key_file": SECRET_FILES["nim"],
        "pinned_file": config.STATE_DIR / "nim-pinned-models.json",
        "no_key_message": "No NVIDIA NIM key saved yet - set one in the Secrets section first.",
        "group": "core",
    },
    "opencode": {
        # Go's own endpoint (flat $10/month), not Zen's pay-as-you-go one. The same key works on both.
        "chat_url": "https://opencode.ai/zen/go/v1/chat/completions",
        "key_file": SECRET_FILES["opencode"],
        "pinned_file": config.STATE_DIR / "opencode-pinned-models.json",
        "no_key_message": "No OpenCode key saved yet - set one in the Secrets section first.",
        "group": "core",
    },
    "evren": {
        # Evren: whatever OpenAI-compatible host the user points at. Base URL from
        # ~/.config/mcp-secrets/evren.url (see _evren_base_url above).
        "chat_url": EVREN_BASE_URL + "/chat/completions",
        "key_file": SECRET_FILES["evren"],
        "pinned_file": config.STATE_DIR / "evren-pinned-models.json",
        "no_key_message": "No Evren key saved yet - set one in the Secrets section first.",
        "group": "core",
    },
    "zai": {
        # Z.ai (GLM models, OpenAI-compatible /paas/v4 API). Same pin/favorite/
        # copy pattern as the other storefronts; key from z.ai/model-api.
        "chat_url": "https://api.z.ai/api/paas/v4/chat/completions",
        "key_file": SECRET_FILES["zai"],
        "pinned_file": config.STATE_DIR / "zai-pinned-models.json",
        "no_key_message": "No Z.ai key saved yet - set one in the Secrets section first.",
        "group": "core",
    },
}


# The nine catalog providers, appended from providers_other's table so key path, pin file and no-key wording have one definition. The rest of this file works for them unchanged (keyed off PROVIDERS).
# "group" keeps /api/secrets reporting only the four wired providers by default, so the key row reads 4 of 4, not 4 of 13.
for _pid, _pcfg in providers_other.OTHER_PROVIDERS.items():
    SECRET_FILES[_pid] = providers_other.key_path(_pid)
    PROVIDERS[_pid] = {
        "chat_url": _pcfg["chat_url"],
        "key_file": SECRET_FILES[_pid],
        "pinned_file": providers_other.pinned_path(_pid),
        "no_key_message": providers_other.no_key_message(_pid),
        "group": "other",
    }


# Keyed on file mtime and size, not a clock, so a write through pinned_add/pinned_remove is seen by the next read. Without it the 4 s poll reads every provider's pin file per endpoint.
_pinned_cache: dict[str, tuple[float, int, list[dict]]] = {}


def _read_pinned(provider: str) -> list[dict]:
    path = PROVIDERS[provider]["pinned_file"]
    try:
        st = path.stat()
    except OSError:
        return []
    hit = _pinned_cache.get(provider)
    if hit is not None and hit[0] == st.st_mtime and hit[1] == st.st_size:
        # A copy: pinned_add() appends to what it gets back before writing, and
        # the cached list must not be what it mutates.
        return list(hit[2])
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        entries = [e for e in data if isinstance(e, dict) and e.get("id")] if isinstance(data, list) else []
    except Exception:
        return []
    _pinned_cache[provider] = (st.st_mtime, st.st_size, entries)
    return list(entries)


def _write_pinned(provider: str, entries: list[dict]) -> None:
    path = PROVIDERS[provider]["pinned_file"]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(entries, indent=2), encoding="utf-8")
    _chmod_600(path)
    # Drop the cached read instead of trusting mtime: two same-length writes in one timestamp tick would read as unchanged.
    _pinned_cache.pop(provider, None)

