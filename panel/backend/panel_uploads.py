"""Pasted-image uploads."""

from __future__ import annotations

import time
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402



UPLOAD_DIR = config.UPLOADS_DIR


_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".gif", ".webp")


# A pasted screenshot is a few MB; without a cap any client could fill the disk.
_MAX_IMAGE_BYTES = 32 * 1024 * 1024


def _too_large(limit: int) -> JSONResponse:
    return JSONResponse({"error": f"file is larger than {limit // (1024 * 1024)} MB"}, status_code=413)


async def upload_image(request: Request) -> JSONResponse:
    """Persists a pasted/dropped image to disk so a text-only model's
    filesystem/vision tools can reach it by path - the chat UI falls back to
    this instead of blocking the attachment when the active model has no
    vision support (see pending-image-path.svelte.ts on the frontend)."""
    try:
        declared = int(request.headers.get("content-length") or 0)
    except ValueError:
        declared = 0
    if declared > _MAX_IMAGE_BYTES + 64 * 1024:  # room for the multipart framing
        return _too_large(_MAX_IMAGE_BYTES)

    # closing the form closes the spooled temp file starlette parsed it into
    async with request.form() as form:
        upload = form.get("file")
        if upload is None or not hasattr(upload, "read"):
            return JSONResponse({"error": "expected a multipart 'file' field"}, status_code=400)

        ext = Path(upload.filename or "").suffix.lower()
        if ext not in _IMAGE_EXTENSIONS:
            ext = ".png"

        data = await upload.read(_MAX_IMAGE_BYTES + 1)
    if len(data) > _MAX_IMAGE_BYTES:
        return _too_large(_MAX_IMAGE_BYTES)

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    dest = UPLOAD_DIR / f"pasted-{int(time.time() * 1000)}{ext}"
    dest.write_bytes(data)

    return JSONResponse({"path": str(dest)})

