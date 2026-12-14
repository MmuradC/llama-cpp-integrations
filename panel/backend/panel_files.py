"""Pending file writes that a human approves from the right bar."""

from __future__ import annotations

import json
import os
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402



# ---------- files server: pending writes (human-approve flow) ----------

# State file mirrored by MCP/files/server.py on every pending-write change, shared across processes. Human flow: the model stages a write, the user clicks in the right bar, this backend does the atomic rename. Shape per handle:
#   {path, staged, size, chunks, created}
FILES_PENDING_STATE = config.STATE_DIR / "mcp-files-pending.json"


def _read_files_pending() -> dict:
    try:
        data = json.loads(FILES_PENDING_STATE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}   # missing/torn file: report empty, never crash panel


async def files_pending(request: Request) -> JSONResponse:
    """List in-flight (staged or buffering) write handles from the shared
    state file the `files` MCP server mirrors. Read-only view for the UI
    - never performs the filesystem rename itself."""
    pending = _read_files_pending()
    rows = [
        {
            "handle": h,
            "path": e.get("path"),
            "staged": e.get("staged") or None,
            "size": e.get("size"),
            "chunks": e.get("chunks"),
            "created": e.get("created"),
        }
        for h, e in pending.items()
    ]
    rows.sort(key=lambda r: r.get("created") or 0, reverse=True)
    return JSONResponse({"pending": rows, "count": len(rows)})


async def files_write_action(request: Request) -> JSONResponse:
    """POST /api/files/{handle}/{action} - confirm or abort a pending
    write for the human's right-bar button. Only these two verbs; no
    arbitrary paths: this backend reads paths from the (mirrored) state
    file, not from the request, and re-validates against the same
    ALLOWED_ROOTS contract before touching the destination."""
    handle = request.path_params["handle"]
    action = request.path_params["action"]
    if action not in ("confirm", "abort"):
        return JSONResponse({"error": "unknown action"}, status_code=404)

    # Read action fresh per call - a mode flip lands immediately.
    pending = _read_files_pending()
    entry = pending.get(handle)
    if entry is None:
        return JSONResponse({"error": "unknown handle (restart or already done?)"}, status_code=404)

    staged = Path(entry.get("staged") or "")
    final = Path(entry.get("path") or "")
    if not str(staged) or not str(final):
        return JSONResponse({"error": "entry missing paths"}, status_code=400)

    # Same root check as the MCP server. Use commonpath, not startswith (which would let /GitHubEvil pass as /GitHub).
    def inside_roots(p: Path) -> bool:
        try:
            return any(
                os.path.commonpath([str(p), root]) == root
                for root in config.WRITE_ROOTS
            )
        except ValueError:   # disjoint paths: fail closed
            return False
    if not (inside_roots(staged) and inside_roots(final)):
        return JSONResponse({"error": "staged/final path outside allowed roots"}, status_code=403)

    if action == "abort":
        try:
            staged.unlink(missing_ok=True)
        except OSError as exc:
            return JSONResponse({"error": str(exc)}, status_code=500)
        pending.pop(handle, None)
        _write_files_state(pending)
        return JSONResponse({"aborted": True, "handle": handle})

    # confirm
    if not staged.is_file():
        pending.pop(handle, None)
        _write_files_state(pending)
        return JSONResponse({"error": "staged file vanished"}, status_code=409)
    try:
        os.replace(staged, final)
        _write_files_state(pending)
    except OSError as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)
    return JSONResponse({"confirmed": True, "handle": handle, "wrote": str(final)})


def _write_files_state(pending: dict) -> None:
    """Write the (mutated) pending state back, atomically, best-effort:
    a UI-confimr happens on the human's click, so a failed mirror write
    leaving one stale row is recoverable by the next refresh."""
    try:
        FILES_PENDING_STATE.parent.mkdir(parents=True, exist_ok=True)
        tmp = FILES_PENDING_STATE.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(pending, f, indent=1)
        os.replace(tmp, FILES_PENDING_STATE)
    except OSError:
        pass

