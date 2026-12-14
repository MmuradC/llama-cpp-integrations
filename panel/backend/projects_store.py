"""Shared storage for the Projects feature, so every device sees the same ones.

The browser keeps projects, chat assignments and memory proposals in its own
IndexedDB. This is the meeting point: each device posts what it changed and gets
back what changed elsewhere since it last asked.

    POST /api/projects/sync  {"since": n, "changes": [{store, id, at, value}]}
        -> {"epoch": "...", "rev": n, "changes": [...]}

``value`` null means the record was deleted; the deletion is kept as a marker so
a device that was offline cannot bring the record back. Of two changes to one
record the one made later (``at``) wins. ``epoch`` changes only when the file is
new, which tells a device to send everything it has again.
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import uuid
from pathlib import Path

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

STORES = ("projects", "assignments", "proposals")
MAX_CHANGES = 2_000
MAX_VALUE_BYTES = 200_000

_LOCK = threading.Lock()


def store_path() -> Path:
    override = os.environ.get("PROJECTS_STORE")

    if override:
        return Path(override).expanduser()

    state = os.environ.get("PANEL_STATE_DIR")

    if state:
        return Path(state).expanduser() / "projects-sync.json"

    import config  # type: ignore

    return Path(config.STATE_DIR) / "projects-sync.json"


def _load() -> dict:
    path = store_path()

    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))

    return {"epoch": uuid.uuid4().hex, "rev": 0, "records": {name: {} for name in STORES}}


def _save(data: dict) -> None:
    path = store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, tmp = tempfile.mkstemp(dir=path.parent, prefix=".projects-")

    with os.fdopen(handle, "w", encoding="utf-8") as out:
        json.dump(data, out, ensure_ascii=False)

    os.replace(tmp, path)


def _valid(change: object) -> bool:
    return (
        isinstance(change, dict)
        and change.get("store") in STORES
        and isinstance(change.get("id"), str)
        and 0 < len(change["id"]) <= 200
        and isinstance(change.get("at"), (int, float))
        and (change.get("value") is None or isinstance(change.get("value"), dict))
        and len(json.dumps(change.get("value"))) <= MAX_VALUE_BYTES
    )


def sync(since: int, changes: list) -> dict:
    with _LOCK:
        existed = store_path().exists()
        data = _load()
        changed = False

        for change in changes:
            if not _valid(change):
                continue

            records = data["records"][change["store"]]
            old = records.get(change["id"])

            if old is not None and change["at"] <= old["at"]:
                continue

            data["rev"] += 1
            records[change["id"]] = {"rev": data["rev"], "at": change["at"], "value": change.get("value")}
            changed = True

        if changed or not existed:
            _save(data)

        # a device ahead of this file (it was removed or restored) gets everything
        if since > data["rev"]:
            since = 0

        newer = [
            {"store": name, "id": key, "at": record["at"], "value": record["value"]}
            for name in STORES
            for key, record in data["records"][name].items()
            if record["rev"] > since
        ]

        return {"epoch": data["epoch"], "rev": data["rev"], "changes": newer}


async def projects_sync(request: Request) -> JSONResponse:
    try:
        body = await request.json()
        since = int(body.get("since") or 0)
        changes = body.get("changes") or []
    except (ValueError, TypeError, AttributeError):
        return JSONResponse({"error": "expected {since, changes}"}, status_code=400)

    if not isinstance(changes, list) or len(changes) > MAX_CHANGES:
        return JSONResponse({"error": f"changes must be a list of at most {MAX_CHANGES}"}, status_code=400)

    return JSONResponse(sync(since, changes))


def build_routes() -> list[Route]:
    return [Route("/api/projects/sync", projects_sync, methods=["POST"])]
