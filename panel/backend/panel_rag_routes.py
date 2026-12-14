"""RAG collection routes."""

from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse
import config  # noqa: E402

from panel_uploads import _too_large
from panel_core import (
    _rag,
    _rag_unavailable,
)


async def rag_list(request: Request) -> JSONResponse:
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    return JSONResponse(await asyncio.to_thread(rag.list_collections))


async def rag_create(request: Request) -> JSONResponse:
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    name = str(body.get("name", "")).strip()
    description = str(body.get("description", "")).strip()
    if not name:
        return JSONResponse({"error": "name is required"}, status_code=400)

    try:
        manifest = await asyncio.to_thread(rag.create_collection, name, description)
    except rag.RagError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return JSONResponse(manifest)


async def rag_get(request: Request) -> JSONResponse:
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    collection_id = request.path_params["id"]
    try:
        manifest = await asyncio.to_thread(rag.get_collection, collection_id)
    except rag.RagError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    return JSONResponse(manifest)


async def rag_delete(request: Request) -> JSONResponse:
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    collection_id = request.path_params["id"]
    try:
        await asyncio.to_thread(rag.delete_collection, collection_id)
    except rag.RagError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    return JSONResponse({"deleted": True})


async def _run_ingestion(collection_id: str, tmp_path: Path, filename: str) -> None:
    rag, _reason = _rag()
    if rag is None:
        tmp_path.unlink(missing_ok=True)
        return
    try:
        await asyncio.to_thread(rag.ingest_document, collection_id, tmp_path, filename)
    except Exception as exc:
        # ingest_document already wrote status="error" to the manifest before re-raising; this keeps the failure visible in the journal too.
        print(f"[rag] ingestion of {filename!r} into {collection_id!r} failed: {exc}", file=sys.stderr)
    finally:
        tmp_path.unlink(missing_ok=True)


# A book-sized PDF is tens of MB; without a cap any client could fill memory and disk.
_MAX_DOCUMENT_BYTES = 200 * 1024 * 1024


async def rag_upload(request: Request) -> JSONResponse:
    """Mirrors upload_image's shape (multipart "file" field, extension-based
    handling) but ingestion runs as a background task instead of blocking -
    an embed call can take real time, especially on a cold model-swap - with
    status tracked in the collection's own manifest.json rather than an
    in-memory job registry, so it survives a panel-backend restart mid-run."""
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    collection_id = request.path_params["id"]
    try:
        rag.get_collection(collection_id)
    except rag.RagError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)

    try:
        declared = int(request.headers.get("content-length") or 0)
    except ValueError:
        declared = 0
    if declared > _MAX_DOCUMENT_BYTES + 64 * 1024:  # room for the multipart framing
        return _too_large(_MAX_DOCUMENT_BYTES)

    # closing the form closes the spooled temp file starlette parsed it into
    async with request.form() as form:
        upload = form.get("file")
        if upload is None or not hasattr(upload, "read"):
            return JSONResponse({"error": "expected a multipart 'file' field"}, status_code=400)

        filename = upload.filename or "document"
        data = await upload.read(_MAX_DOCUMENT_BYTES + 1)

    if len(data) > _MAX_DOCUMENT_BYTES:
        return _too_large(_MAX_DOCUMENT_BYTES)

    tmp_dir = config.RAG_UPLOADS_DIR
    tmp_dir.mkdir(parents=True, exist_ok=True)
    tmp_path = tmp_dir / f"{int(time.time() * 1000)}-{Path(filename).name}"
    tmp_path.write_bytes(data)

    asyncio.create_task(_run_ingestion(collection_id, tmp_path, filename))
    return JSONResponse({"filename": filename, "status": "processing"})


async def rag_delete_document(request: Request) -> JSONResponse:
    rag, reason = _rag()
    if rag is None:
        return _rag_unavailable(reason)
    collection_id = request.path_params["id"]
    doc_id = request.path_params["doc_id"]
    try:
        manifest = await asyncio.to_thread(rag.delete_document, collection_id, doc_id)
    except rag.RagError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    return JSONResponse(manifest)

