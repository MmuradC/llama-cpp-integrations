"""Persistent memory for the web UI: notes the model saves and reads across chats.

A desktop agent keeps an index of short markdown notes (who the user is, how they
like to work, project facts) and loads it at the start of every conversation. This
is the same idea for the llama.cpp UI: each memory is one markdown file with a
small frontmatter block, in ``<state>/memory``. The UI fetches the index when a
chat starts and exposes memory_save / memory_read / memory_list / memory_forget as
client tools that call the routes below.

    GET    /api/memory                 -> {"memories": [...], "index": "<text>"}
    GET    /api/memory/{name}          -> one memory with its body
    POST   /api/memory                 -> upsert {name, description, type, body}
    DELETE /api/memory/{name}

Names are slugs (a-z, 0-9, dash, underscore); size and count are bounded so a
runaway model cannot fill the disk.
"""
from __future__ import annotations

import os
import re
import tempfile
import threading
import time
from pathlib import Path

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

TYPES = ("user", "feedback", "project", "reference")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
MAX_BODY = 20_000
MAX_DESCRIPTION = 200
MAX_MEMORIES = 200
INDEX_LIMIT = 4_000
INLINE_LIMIT = 240

_LOCK = threading.Lock()


def memory_dir() -> Path:
    override = os.environ.get("MEMORY_DIR")

    if override:
        base = Path(override).expanduser()
    else:
        state = os.environ.get("PANEL_STATE_DIR")
        base = Path(state).expanduser() / "memory" if state else _default_state() / "memory"

    base.mkdir(parents=True, exist_ok=True)

    return base


def _default_state() -> Path:
    try:
        import config  # type: ignore

        return Path(config.STATE_DIR)
    except Exception:
        return Path.home() / ".local" / "share" / "llama-panel"


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", str(name).strip().lower()).strip("-_")

    return slug[:64]


def _path(name: str) -> Path:
    return memory_dir() / f"{name}.md"


def _render(name: str, description: str, kind: str, body: str, updated: float) -> str:
    return (
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        f"type: {kind}\n"
        f"updated: {updated:.0f}\n"
        "---\n\n"
        f"{body.strip()}\n"
    )


def _parse(text: str, name: str) -> dict:
    meta = {"name": name, "description": "", "type": "reference", "updated": 0.0}
    body = text

    if text.startswith("---\n"):
        end = text.find("\n---\n", 4)

        if end != -1:
            for line in text[4:end].splitlines():
                key, _, value = line.partition(":")
                key = key.strip()

                if key in meta and key != "name":
                    meta[key] = float(value) if key == "updated" and value.strip().replace(".", "", 1).isdigit() else value.strip()

            body = text[end + 5 :]

    meta["body"] = body.strip()

    return meta


def _write_atomic(path: Path, text: str) -> None:
    handle, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")

    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(text)

        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass

        raise


def list_memories() -> list:
    out = []

    for path in sorted(memory_dir().glob("*.md")):
        try:
            parsed = _parse(path.read_text(encoding="utf-8"), path.stem)
        except OSError:
            continue

        parsed["bytes"] = len(parsed["body"].encode("utf-8"))
        flat = " ".join(parsed.pop("body").split())
        # a short note is shown in full: the model sees the fact itself, not just
        # that a note about it exists
        parsed["snippet"] = flat if len(flat) <= INLINE_LIMIT else ""
        out.append(parsed)

    out.sort(key=lambda item: item["updated"], reverse=True)

    return out


def index_text(memories: list | None = None) -> str:
    """The compact index the UI puts in the system prompt."""
    lines = []

    for item in memories if memories is not None else list_memories():
        line = f"- {item['name']} ({item['type']}): {item['description']}"

        if item.get("snippet"):
            line += f" - {item['snippet']}"

        lines.append(line.rstrip())

    text = "\n".join(lines)

    return text if len(text) <= INDEX_LIMIT else text[:INDEX_LIMIT].rsplit("\n", 1)[0] + "\n- ..."


class MemoryError_(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def read_memory(name: str) -> dict:
    name = slugify(name)

    if not NAME_RE.match(name):
        raise MemoryError_("invalid memory name")

    path = _path(name)

    if not path.is_file():
        raise MemoryError_(f"no memory named {name!r}", 404)

    return _parse(path.read_text(encoding="utf-8"), name)


def save_memory(name: str, description: str, kind: str, body: str) -> dict:
    name = slugify(name)

    if not NAME_RE.match(name):
        raise MemoryError_("name must be a short slug (letters, digits, - and _)")

    if kind not in TYPES:
        raise MemoryError_(f"type must be one of {', '.join(TYPES)}")

    body = str(body or "")

    if not body.strip():
        raise MemoryError_("body is empty")

    if len(body.encode("utf-8")) > MAX_BODY:
        raise MemoryError_(f"body is larger than {MAX_BODY} bytes")

    description = " ".join(str(description or "").split())[:MAX_DESCRIPTION]

    if not description:
        raise MemoryError_("description is required (one line: what this memory is for)")

    with _LOCK:
        path = _path(name)
        existed = path.is_file()

        if not existed and len(list(memory_dir().glob("*.md"))) >= MAX_MEMORIES:
            raise MemoryError_(f"memory is full ({MAX_MEMORIES} notes); forget one first", 409)

        now = time.time()
        _write_atomic(path, _render(name, description, kind, body, now))

    return {"name": name, "created": not existed, "bytes": len(body.encode("utf-8"))}


def forget_memory(name: str) -> dict:
    name = slugify(name)

    if not NAME_RE.match(name):
        raise MemoryError_("invalid memory name")

    with _LOCK:
        path = _path(name)

        if not path.is_file():
            raise MemoryError_(f"no memory named {name!r}", 404)

        path.unlink()

    return {"name": name, "forgotten": True}


def _error(exc: MemoryError_) -> JSONResponse:
    return JSONResponse({"error": str(exc)}, status_code=exc.status)


async def route_list(request: Request) -> JSONResponse:
    memories = list_memories()

    return JSONResponse({"memories": memories, "index": index_text(memories)})


async def route_read(request: Request) -> JSONResponse:
    try:
        return JSONResponse(read_memory(request.path_params["name"]))
    except MemoryError_ as exc:
        return _error(exc)


async def route_save(request: Request) -> JSONResponse:
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    if not isinstance(body, dict):
        return JSONResponse({"error": "expected an object"}, status_code=400)

    try:
        return JSONResponse(
            save_memory(body.get("name", ""), body.get("description", ""), body.get("type", "reference"), body.get("body", ""))
        )
    except MemoryError_ as exc:
        return _error(exc)


async def route_forget(request: Request) -> JSONResponse:
    try:
        return JSONResponse(forget_memory(request.path_params["name"]))
    except MemoryError_ as exc:
        return _error(exc)


def build_routes() -> list:
    return [
        Route("/api/memory", route_list, methods=["GET"]),
        Route("/api/memory", route_save, methods=["POST"]),
        Route("/api/memory/{name}", route_read, methods=["GET"]),
        Route("/api/memory/{name}", route_forget, methods=["DELETE"]),
    ]
