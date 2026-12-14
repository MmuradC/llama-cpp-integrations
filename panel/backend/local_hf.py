"""Local-model endpoints for the panel backend.

Two jobs:

* `/api/local/*` - read the router's own model list and drive its lifecycle
  (load / unload / delete / download). "The router" is LLAMA_URL: the machine
  the page is open on. Local models are never proxied, so this works the same
  on the desktop or the server.

* `/api/local/hardware` - the GPU and RAM, so the UI's Discover rows can say
  whether a quant fits. Finding and downloading models is the UI's own Discover
  page, which posts to the router's `POST /models`.

The router is the only component that owns model state, so nothing here caches
or second-guesses it: actions are forwarded and the router's error text is
passed through, because that text ("model is already running", "model limit
reached") is what the page needs to show.

Public HF repos need no token; gated ones need LLAMA_ARG_HF_TOKEN on the
*server* unit, not here.

`build_routes(router_url)` returns Starlette routes for server.py to splice in
before its catch-all; this module never imports the app.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

HF_API = "https://huggingface.co/api"

# Respect the standard Hugging Face overrides, then the usual per-user cache.
HF_CACHE_DIR = Path(
    os.environ.get("HF_HUB_CACHE")
    or (Path(os.environ["HF_HOME"]) / "hub" if os.environ.get("HF_HOME") else None)
    or (Path.home() / ".cache" / "huggingface" / "hub")
)

# Repos llama.cpp proxies instead of loading. They appear in /models next to real files, so they are counted apart.
# One prefix per remote preset provider (the four wired plus the nine catalog ones, see providers_other.py). A provider left out counts as a file on disk.
REMOTE_PREFIXES = (
    "evren/",
    "nim/",
    "opencode/",
    "openrouter/",
    "zai/",
    "claude/",
    "chatgpt/",
    "gemini/",
    "muse/",
    "grok/",
    "mimo/",
    "qwen/",
    "kimi/",
    "deepseek/",
    "groq/",
    "sambanova/",
    "cerebras/",
)

# the quantisation at the end of a file name, and the shard counter after it
_QUANT_TAG = re.compile(r"(?:^|[-._])((?:IQ|TQ|Q)\d+(?:_[A-Z0-9]+)*|BF16|FP?16|F32)$", re.IGNORECASE)
_SHARD = re.compile(r"-\d{5}-of-\d{5}$")
# "9B", "1.7b", "E4B" in a repo name; the "A3B" of a mixture of experts is not a size
_HEADERS = {"User-Agent": "llama-cpp-integrations-panel/1.0"}


# helpers

def _err(payload: Any, status: int, fallback: str) -> JSONResponse:
    """Pull a useful message out of a llama.cpp error body.

    The server answers errors as {"error": {"message": ...}}; anything else
    (a proxy error page, an exception string) is passed through raw.
    """
    detail = ""
    if isinstance(payload, dict):
        err = payload.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(err or "")
    return JSONResponse({"ok": False, "error": detail or fallback}, status_code=status)


async def _router_models(router_url: str) -> dict[str, Any]:
    async with httpx.AsyncClient() as client:
        resp = await client.get(f"{router_url}/models", timeout=10)
        resp.raise_for_status()
        return resp.json()


def _rows(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten the router's model list for the page.

    Locals first (that is what the section is for), then the remote provider
    presets, each group sorted by name.
    """
    entries = data.get("data") or []
    if not isinstance(entries, list):
        return []

    rows: list[dict[str, Any]] = []
    for e in entries:
        if not isinstance(e, dict):
            continue
        name = str(e.get("id") or "")
        if not name:
            continue
        status = e.get("status") or {}
        state = status.get("value") if isinstance(status, dict) else status
        rows.append(
            {
                "id": name,
                # The single alias is what the chat model list shows, so it is
                # the friendlier of the two names to display beside the id.
                "alias": (e.get("aliases") or [None])[0],
                "state": str(state or "unknown"),
                # "sleeping": weights resident but idle. "loading"/"downloading": the progress states worth polling.
                # The router says where an entry comes from; the prefixes cover builds that do not.
                "remote": e.get("source") == "remote" or name.startswith(REMOTE_PREFIXES),
            }
        )

    rows.sort(key=lambda r: (r["remote"], r["id"].lower()))
    return rows


def _cache_bytes() -> int | None:
    """Size of the HF hub cache, or None when it cannot be read."""
    if not HF_CACHE_DIR.is_dir():
        return None
    total = 0
    try:
        for path in HF_CACHE_DIR.rglob("*"):
            if path.is_file() and not path.is_symlink():
                total += path.stat().st_size
    except OSError:
        return None
    return total


def _vram_mib() -> tuple[int | None, int | None]:
    """(total, free) VRAM in MiB, or Nones with no NVIDIA device. Run in a thread."""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total,memory.free", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if out.returncode == 0 and out.stdout.strip():
            total, free = out.stdout.strip().splitlines()[0].split(",")
            return int(total), int(free)
    except Exception:
        pass
    return None, None


def _quant_files(tree: list[Any]) -> list[dict[str, Any]]:
    """The downloadable quantisations of a repo, smallest first: `bytes` is the
    download, `memory` what has to be loaded. Shards are added up; projectors,
    draft heads, adapters and imatrix data are not models of their own.

    A shard that is a copy of a file under engram/ is the n-gram lookup table
    (Qwen4), which llama.cpp reads from disk as it needs it (--lazy-mode). A
    repo without that folder is judged by the repeated last shard instead."""
    files = [item for item in tree if isinstance(item, dict)]
    tables = {
        int(item.get("size") or 0) for item in files
        if str(item.get("path") or "").lower().startswith("engram/")
    }
    # Without an engram/ folder (common in fine-tunes) the table ships as the last shard of every quant, with the same size each time. A later shard whose size repeats across quants is that table.
    later: dict[int, set[str]] = {}
    for item in files:
        name = str(item.get("path") or "").split("/")[-1]
        shard = re.search(r"-(\d{5})-of-\d{5}\.gguf$", name, re.IGNORECASE)
        if shard and int(shard.group(1)) > 1:
            later.setdefault(int(item.get("size") or 0), set()).add(_SHARD.sub("", name[: -len(".gguf")]))
    tables |= {size for size, stems in later.items() if size and len(stems) > 1}
    sizes: dict[str, list[int]] = {}
    for item in files:
        path = str(item.get("path") or "")
        low = path.lower()
        if not low.endswith(".gguf") or any(side in low for side in ("mmproj", "imatrix", "mtp", "lora")):
            continue
        stem = _SHARD.sub("", path.split("/")[-1][: -len(".gguf")])
        total = sizes.setdefault(stem, [0, 0])
        size = int(item.get("size") or 0)
        total[0] += size
        total[1] += 0 if size in tables else size

    quants: dict[str, list[int]] = {}
    # shortest name first, so a variant does not stand in for the plain file
    for stem in sorted(sizes, key=lambda name: (len(name), name)):
        tag = _QUANT_TAG.search(stem)
        quants.setdefault(tag.group(1).upper() if tag else stem, sizes[stem])

    return [
        {"name": name, "bytes": total, "memory": memory}
        for name, (total, memory) in sorted(quants.items(), key=lambda q: q[1])
    ]


def _ram_mib() -> int | None:
    """Physical memory in MiB, None where the system cannot be asked this way."""
    try:
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // (1024 * 1024)
    except (AttributeError, OSError, ValueError):
        return None


# route factory

def build_routes(router_url: str) -> list[Route]:
    """Starlette routes bound to one router URL."""
    totals_cache: dict[str, int | None] = {}

    # ---------------------------------------------------------------- local --

    async def local_models(_request: Request) -> JSONResponse:
        """The router's own model list, annotated for the section."""
        try:
            data = await _router_models(router_url)
        except Exception as exc:
            return JSONResponse(
                {"ok": False, "error": f"router unreachable: {str(exc)[:160]}"}, status_code=502
            )

        rows = _rows(data)
        return JSONResponse(
            {
                "ok": True,
                "models": rows,
                "local_count": sum(1 for r in rows if not r["remote"]),
                "remote_count": sum(1 for r in rows if r["remote"]),
                "cache_bytes": await asyncio.to_thread(_cache_bytes),
            }
        )

    async def _quant_total(repo: str, quant: str) -> int | None:
        """Download size of one quant, cached: the tree is read once per repo."""
        key = f"{repo}:{quant}".lower()
        if key in totals_cache:
            return totals_cache[key]
        try:
            async with httpx.AsyncClient(follow_redirects=True) as client:
                resp = await client.get(
                    f"{HF_API}/models/{repo}/tree/main",
                    params={"recursive": "true"},
                    headers=_HEADERS,
                    timeout=20,
                )
                resp.raise_for_status()
                tree = resp.json()
        except Exception:
            return None
        for item in _quant_files(tree):
            totals_cache[f"{repo}:{item['name']}".lower()] = item["bytes"]
        projectors = [
            int(f.get("size") or 0)
            for f in tree
            if isinstance(f, dict) and "mmproj" in str(f.get("path") or "").lower()
        ]
        totals_cache[f"{repo}:mmproj".lower()] = min(projectors) if projectors else 0
        return totals_cache.get(key)

    async def local_downloads(request: Request) -> JSONResponse:
        """Downloads the router is running now, with the bytes on disk so far.

        The router only says "downloading"; the partial files it leaves in the
        hub cache (listed in unfinished-downloads.json) show how far it is."""
        try:
            data = json.loads((HF_CACHE_DIR / "unfinished-downloads.json").read_text(encoding="utf-8"))
        except Exception:
            data = {}
        # the file also lists downloads that were cut short; only the ones the
        # router is running right now count as in progress
        try:
            running = {r["id"] for r in _rows(await _router_models(router_url)) if r["state"] == "downloading"}
        except Exception:
            running = None
        rows = []
        for entry in data.get("downloads") or []:
            name = str(entry.get("model") or "")
            if running is not None and name not in running:
                continue
            repo, _, quant = name.partition(":")
            # everything fetched so far for this repo: finished files and the
            # partial ones alike, so the count never drops when a file completes
            done = 0
            blobs = HF_CACHE_DIR / ("models--" + repo.replace("/", "--")) / "blobs"
            try:
                done = sum(f.stat().st_size for f in blobs.iterdir() if f.is_file())
            except OSError:
                pass
            total = await _quant_total(repo, quant.upper()) if repo and quant else None
            if total is not None and "mmproj" in (entry.get("sidecars") or []):
                total += await _quant_total(repo, "mmproj") or 0
            rows.append({"model": name, "bytes": done, "total": total})
        return JSONResponse({"ok": True, "downloads": rows})

    async def local_hardware(request: Request) -> JSONResponse:
        """This machine's GPU and RAM, so the Discover rows can say what fits."""
        total_vram, free_vram = await asyncio.to_thread(_vram_mib)
        return JSONResponse(
            {
                "ok": True,
                "total_vram_mib": total_vram,
                "free_vram_mib": free_vram,
                "total_ram_mib": _ram_mib(),
            }
        )

    return [
        Route("/api/local/hardware", local_hardware, methods=["GET"]),
        Route("/api/local/models", local_models, methods=["GET"]),
        Route("/api/local/downloads", local_downloads, methods=["GET"]),
    ]
