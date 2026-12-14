"""Conversation sync and the shared multi-device store: SQLite-backed chats, devices, locks, SSE."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import threading
import time
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
import config  # noqa: E402
import store_db  # noqa: E402



# ---------- conversation sync (multi-device, opt-in) ----------
# One file per conversation plus a small index, not one 86 MB blob: the blob was rewritten on every push (98 MB peak), so a push now touches only accepted conversations.
# Layout under STATE_DIR/conversation-sync/:
#   index.json                  {convId: {lastModified, messages, bytes, broken, name}}
#   conversations/<convId>.json {"conversation": {...}, "messages": [...]}
#   tombstones.json             kept for the API shape; clients send none
# The index holds what a delta query needs (including a "broken" flag for messages with a missing parent), so /status and batch planning read no conversation file.
CONVERSATION_SYNC_DIR = config.STATE_DIR / "conversation-sync"


_SYNC_LOCK = threading.Lock()


def _sync_safe_name(conv_id: str) -> str:
    """Conversation ids are uuids or short base36 tokens; anything else is
    hashed so a hostile id can never escape the directory."""
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", conv_id)

    return cleaned if cleaned == conv_id and cleaned else hashlib.sha256(conv_id.encode()).hexdigest()[:32]


def _sync_read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except Exception as exc:
        print(f"[conversation-sync] unreadable {path.name}: {exc}", file=sys.stderr)

        return default


def _sync_write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":"), sort_keys=True), encoding="utf-8")
    tmp.replace(path)


# ---------- conversation store: SQLite (see store_db.py) ----------
# One database holds chats, messages, tombstones, message deletions and the revision counter, so they change together. The old one-JSON-per-chat layout rewrote 30 MB per streamed batch and could disagree with itself after a crash.
# Devices and chat locks stay in store-meta.json: small, ephemeral, rewritten constantly.
STORE_DB_FILE = CONVERSATION_SYNC_DIR / "store.sqlite3"


_STORE_DB = store_db.StoreDB(STORE_DB_FILE)


_STORE_IMPORT_LOCK = threading.Lock()


def _store_import_json(db) -> None:
    """One-time import of the JSON layout. The JSON files are left in place."""
    if db.get_flag("imported_json"):
        return

    index = _sync_read_json(CONVERSATION_SYNC_DIR / "index.json", {})
    index = index if isinstance(index, dict) else {}
    meta = _sync_read_json(STORE_META_FILE, {})
    deleted = _sync_read_json(CONVERSATION_SYNC_DIR / "deleted.json", {})
    removed = _sync_read_json(CONVERSATION_SYNC_DIR / "removed-messages.json", {})
    files = CONVERSATION_SYNC_DIR / "conversations"
    imported = rows_total = 0

    with db.tx() as conn:
        for chat_id, entry in index.items():
            data = _sync_read_json(files / f"{_sync_safe_name(chat_id)}.json", None)

            if not isinstance(data, dict):
                continue

            rev = max(int((entry or {}).get("rev") or 0), 1)
            rows = [row for row in data.get("messages") or [] if isinstance(row, dict)]
            conversation = data.get("conversation") or {"id": chat_id}
            db.import_chat(conn, chat_id, conversation, rows, rev)
            imported += 1
            rows_total += len(rows)

        db.import_state(
            conn,
            int((meta or {}).get("rev") or 0),
            deleted if isinstance(deleted, dict) else {},
            removed if isinstance(removed, dict) else {},
        )
        db.set_flag(conn, "imported_json", "1")

    if imported:
        print(f"[store] imported {imported} chat(s), {rows_total} message(s) from JSON into SQLite", file=sys.stderr)


def _store_db():
    db = _STORE_DB

    if db.get_flag("imported_json") is None:
        with _STORE_IMPORT_LOCK:
            _store_import_json(db)

    return db


def _store_close_db() -> None:
    _STORE_DB.close()


def _sync_load_index() -> dict:
    return _store_db().chat_index()


def _store_deleted() -> dict:
    return _store_db().deleted()


def _sync_read_conversation(conv_id: str) -> dict | None:
    db = _store_db()
    conversation = db.get_conversation(conv_id)

    if conversation is None:
        return None

    return {"conversation": conversation, "messages": db.get_rows(conv_id)}


def _sync_write_conversation(conv_id: str, conversation: dict, messages: list) -> dict:
    """Replace a whole chat (repairs, tests). Normal traffic goes through
    _store_apply_mutations, which only touches the rows that changed."""
    db = _store_db()

    with db.tx() as conn:
        stamp = db.rev() + 1
        db.replace_chat(conn, conv_id, conversation, messages, "", stamp)

    return db.chat_index()[conv_id]


def _store_meta() -> dict:
    meta = _sync_read_json(STORE_META_FILE, {})
    return {
        "rev": _store_db().rev(),
        "locks": meta.get("locks") or {},
        "devices": meta.get("devices") or {},
    }


def _sync_repair_conversation(conv_id: str) -> dict | None:
    """Make one conversation's message tree self-consistent again.

    A parent that does not exist cannot be invented - the missing message's
    content is gone. What CAN be fixed is the damage it causes: orphans are
    re-attached to the conversation's root (or the earliest message becomes the
    root when there is none), and a currNode pointing at a missing message is
    moved to the newest one. Every row it changes gets a new revision so the
    other devices receive the repair.
    """
    db = _store_db()

    with db.tx() as conn:
        conversation = db.get_conversation(conv_id)

        if conversation is None:
            return None

        messages = db.get_rows(conv_id)
        ids = {row.get("id") for row in messages}

        if not any(row.get("parent") and row.get("parent") not in ids for row in messages):
            return {"conversation": conv_id, "repaired": 0}

        stamp = db.rev() + 1
        roots = [row for row in messages if not row.get("parent")]
        ordered = sorted(messages, key=lambda row: float(row.get("timestamp") or 0))
        root = roots[0] if roots else (ordered[0] if ordered else None)
        repaired = 0

        # The chosen root can be the orphan itself. Promote it to a real root first so the repair is idempotent.
        if root is not None and root.get("parent") and root["parent"] not in ids:
            root["parent"] = None
            root["_rev"] = stamp
            repaired += 1

        for row in messages:
            parent = row.get("parent")

            if row is root:
                continue

            if parent and parent not in ids:
                row["parent"] = root.get("id") if root else None
                row["_rev"] = stamp
                repaired += 1

        curr = conversation.get("currNode")

        if curr and curr not in ids:
            conversation["currNode"] = ordered[-1].get("id") if ordered else None

        db.replace_chat(conn, conv_id, conversation, messages, "", stamp)

    return {"conversation": conv_id, "repaired": repaired}


async def conversation_sync_repair(request: Request) -> JSONResponse:
    """Repair every conversation whose tree has a missing parent."""

    def run() -> tuple[list, dict, list]:
        index = _store_db().chat_index()
        result = []
        touched = []

        for conv_id in [cid for cid, entry in index.items() if int(entry.get("broken") or 0) > 0]:
            outcome = _sync_repair_conversation(conv_id)

            if outcome is None:
                continue

            result.append(outcome)

            if outcome["repaired"]:
                touched.append(conv_id)

        return result, _sync_health(_store_db().chat_index()), touched

    result, health, touched = await asyncio.to_thread(run)

    if touched:
        _store_publish({"chats": touched, "rev": _store_db().rev(), "type": "mutation"})

    print(
        f"[conversation-sync] repair: {len(result)} conversation(s), "
        f"{sum(item['repaired'] for item in result)} orphan edge(s) re-attached; "
        f"broken now {len(health['broken_conversations'])}",
        file=sys.stderr,
    )

    return JSONResponse({"repaired": result, "health": health})


def _sync_health(index: dict) -> dict:
    broken = [conv_id for conv_id, entry in index.items() if int(entry.get("broken") or 0) > 0]

    return {
        "broken_conversations": sorted(broken),
        "conversations": len(index),
        "messages": sum(int(entry.get("messages") or 0) for entry in index.values()),
        "tombstones": _store_db().deleted_count(),
    }


async def conversation_sync_status(request: Request) -> JSONResponse:
    return JSONResponse(await asyncio.to_thread(lambda: _sync_health(_store_db().chat_index())))


def _store_apply_mutations(device_id: str, ops: list) -> tuple[int, list]:
    """Apply one device's writes in a single transaction. Returns the new
    revision and the chat ids that changed (for the SSE fan-out). An op that
    changes nothing does not move the revision or wake the other devices."""
    db = _store_db()
    changed: list[str] = []

    with _SYNC_LOCK:
        meta = _store_meta()

    with db.tx() as conn:
        rev = db.rev()

        for op in ops:
            if not isinstance(op, dict):
                continue

            kind = op.get("kind")
            chat_id = str(op.get("chat") or "")

            if not chat_id:
                continue

            lock = _store_lock_state(meta, chat_id)

            if lock and lock.get("device") != device_id:
                # The lock stays advisory (see the read-only banner): vetoing the write dropped edits when a chat is open on two devices. Logged, so a lock fight is visible.
                print(
                    f"[store] write past lock: chat={chat_id} kind={kind} "
                    f"device={device_id} holder={lock.get('device')}",
                    file=sys.stderr,
                )

            if kind == "delete":
                rev += 1
                db.delete_chat(conn, chat_id, rev)
                changed.append(chat_id)

                continue

            if kind == "messages-delete":
                ids = {str(item) for item in (op.get("ids") or []) if item}

                if ids and db.delete_messages(conn, chat_id, ids, rev + 1):
                    rev += 1
                    changed.append(chat_id)

                continue

            if kind not in ("messages-upsert", "conversation"):
                continue

            bulk = kind == "conversation"

            # A bulk push (migration, shell repair) never revives a chat deleted on purpose; the sender had not heard yet. Only a precise message write is new activity.
            if bulk and db.is_deleted(chat_id):
                continue

            incoming = [row for row in (op.get("messages") or []) if isinstance(row, dict)]
            incoming_conversation = op.get("conversation")

            if not isinstance(incoming_conversation, dict):
                incoming_conversation = None

            # A conversation with no messages is not worth storing (the phone
            # produced zero-message ghosts that were re-pushed every cycle).
            if not incoming and not db.has_chat(chat_id):
                continue

            # A working directory is a path on a SPECIFIC machine and every device
            # shares one history: stamp the device onto the synthetic note.
            device_name = str(
                _chat_devices().get(chat_id)
                or (incoming_conversation or db.get_conversation(chat_id) or {}).get("toolDevice")
                or ((meta.get("devices") or {}).get(device_id) or {}).get("name")
                or device_id
            )
            stamped = []

            for message in incoming:
                content = str(message.get("content") or "")

                if content.startswith("Set working directory to ") and "(on " not in content:
                    message = {**message, "content": f"{content} (on {device_name})"}

                stamped.append(message)

            stamp = rev + 1
            touched, wrote = db.write_chat(
                conn, chat_id, incoming_conversation, stamped, device_id, stamp, replace_existing=not bulk
            )

            if not wrote:
                continue

            rev = stamp
            db.clear_tombstone(conn, chat_id)
            changed.append(chat_id)
            if bulk or touched > 3:
                # single-row streaming writes would flood the journal
                print(
                    f"[store] write {chat_id}: kind={kind} incoming={len(incoming)} changed={touched}",
                    file=sys.stderr,
                )

    return db.rev(), changed


def _store_snapshot_build(since: int, max_bytes: int, after_rev: int, device: str) -> dict:
    payload = _store_db().snapshot(since, max_bytes, after_rev, device)

    with _SYNC_LOCK:
        meta = _store_meta()

    payload["locks"] = {
        chat_id: lock.get("device") for chat_id, lock in (meta.get("locks") or {}).items()
    }

    return payload


def _sync_broken_count(messages: list) -> int:
    ids = {row.get("id") for row in messages}

    return sum(1 for row in messages if row.get("parent") and row.get("parent") not in ids)


# A streaming reply rewrites one conversation dozens of times, and parsing 30 MB per flush blocked the panel. Keep the last few parsed, validated by mtime and size.














# ---------- shared store: server is the source of truth ----------
# Every device reads and writes one store here, so a chat changed anywhere shows everywhere within a moment (SSE). New: a revision counter, per-chat locks and a device registry ("Devices").
# Locks exist because a shared store removes the merge that hid conflicts: two writers would interleave message trees. One writer per chat; taking over is explicit.
STORE_META_FILE = CONVERSATION_SYNC_DIR / "store-meta.json"


DEVICE_ONLINE_SECONDS = 25


# Drop a device that has not reported for this long: every browser profile that opened the app leaves a row (test profiles showed fifteen "devices", two real).
DEVICE_FORGET_SECONDS = 900


LOCK_TTL_SECONDS = 30


_store_subscribers: list = []


def _store_prune_devices(meta: dict) -> bool:
    """Forget devices that stopped reporting long ago; returns True if any went."""
    devices = meta.get("devices") or {}
    cutoff = time.time() - DEVICE_FORGET_SECONDS
    stale = [did for did, info in devices.items() if float(info.get("last_seen") or 0) < cutoff]

    for did in stale:
        devices.pop(did, None)

    return bool(stale)


def _store_save_meta(meta: dict) -> None:
    _sync_write_json(STORE_META_FILE, meta)


def _store_publish(event: dict) -> None:
    """Fan out to every connected device's SSE stream (best effort)."""
    for queue in list(_store_subscribers):
        try:
            queue.put_nowait(event)
        except Exception:
            pass


def _store_device_online(device: dict) -> bool:
    return time.time() - float(device.get("last_seen") or 0) < DEVICE_ONLINE_SECONDS


def _store_lock_state(meta: dict, chat_id: str) -> dict | None:
    lock = (meta.get("locks") or {}).get(chat_id)

    if not lock:
        return None

    holder = lock.get("device")
    device = (meta.get("devices") or {}).get(holder) or {}

    # A lock whose device stopped reporting is dead: take it silently, otherwise
    # a closed laptop would freeze a chat for everyone.
    if time.time() - float(lock.get("ts") or 0) > LOCK_TTL_SECONDS and not _store_device_online(device):
        (meta.get("locks") or {}).pop(chat_id, None)

        return None

    return lock


async def _store_body(request: Request) -> dict | None:
    """Parse a store request body, tolerating a client that went away.

    A browser navigates mid-request all the time; starlette raises while reading
    the body and an unhandled raise turned every such abort into a 500 with a
    traceback in the journal (measured 2026-11-13). A closed connection is not
    a server error.
    """
    try:
        body = await request.json()
    except Exception:
        return None

    return body if isinstance(body, dict) else None


async def store_device_forget(request: Request) -> JSONResponse:
    """Drop a browser from the list now; an open one reports in again by itself."""
    with _SYNC_LOCK:
        meta = _store_meta()

        if meta["devices"].pop(request.path_params["id"], None) is None:
            return JSONResponse({"error": "unknown device"}, status_code=404)

        _store_save_meta(meta)

    _store_publish({"type": "devices"})

    return JSONResponse({"ok": True})


CHAT_DEVICE_FILE = CONVERSATION_SYNC_DIR / "chat-devices.json"


def _chat_devices() -> dict:
    data = _sync_read_json(CHAT_DEVICE_FILE, {})

    return data if isinstance(data, dict) else {}


async def store_chat_device_get(request: Request) -> JSONResponse:
    chat = str(request.query_params.get("chat") or "")

    with _SYNC_LOCK:
        return JSONResponse({"chat": chat, "device": _chat_devices().get(chat)})


async def store_chat_device_set(request: Request) -> JSONResponse:
    """Remember which machine a chat's paths belong to.

    Deliberately NOT a field on the conversation row: the app keeps its own copy
    of that row in memory and rewrites it whole on the next save, which silently
    deleted a toolDevice field (the chip fell back to "Set the device" a moment
    after the pick, reported 2026-11-13). This map belongs to the panel and the
    app never touches it.
    """
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    chat = str(body.get("chat") or "")
    device = body.get("device")
    device = str(device).strip() if device else None

    if not chat:
        return JSONResponse({"error": "chat required"}, status_code=400)

    with _SYNC_LOCK:
        devices = _chat_devices()

        if device:
            devices[chat] = device
        else:
            devices.pop(chat, None)

        _sync_write_json(CHAT_DEVICE_FILE, devices)

    _store_publish({"chat": chat, "type": "chat-device"})

    return JSONResponse({"chat": chat, "device": device})


async def store_device_register(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device_id = str(body.get("id") or "").strip()

    if not device_id:
        return JSONResponse({"error": "device id required"}, status_code=400)

    with _SYNC_LOCK:
        meta = _store_meta()
        _store_prune_devices(meta)
        devices = meta["devices"]
        previous = devices.get(device_id) or {}
        devices[device_id] = {
            "chat": body.get("chat"),
            "model": body.get("model"),
            "name": str(body.get("name") or previous.get("name") or device_id)[:60],
            "platform": str(body.get("platform") or previous.get("platform") or "")[:40],
            "rev": int(body.get("rev") or 0),
            "last_seen": time.time(),
        }
        _store_save_meta(meta)
        listed = [
            {
                **info,
                "id": cid,
                "online": _store_device_online(info),
            }
            for cid, info in devices.items()
        ]

    # A chat can arrive as a shell: the row comes, the messages never do (a nameless, empty chat on the desktop). The rev cursor cannot heal it.
    # So each heartbeat tells the device which chats are empty here or only a nameless stub; a device holding the data pushes it unprompted.
    shells = sorted(
        cid
        for cid, entry in (_sync_load_index() or {}).items()
        if int(entry.get("messages") or 0) == 0 or not entry.get("name")
    )[:50]

    _store_publish({"type": "devices"})

    return JSONResponse({"devices": listed, "rev": meta["rev"], "shells": shells})


async def store_devices(request: Request) -> JSONResponse:
    with _SYNC_LOCK:
        meta = _store_meta()

        if _store_prune_devices(meta):
            _store_save_meta(meta)

        listed = [{**info, "id": cid, "online": _store_device_online(info)} for cid, info in meta["devices"].items()]

    return JSONResponse({"devices": sorted(listed, key=lambda item: item.get("name") or "")})


async def store_lock(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device_id = str(body.get("device") or "")
    chat_id = str(body.get("chat") or "")
    force = bool(body.get("force"))

    if not device_id or not chat_id:
        return JSONResponse({"error": "device and chat required"}, status_code=400)

    with _SYNC_LOCK:
        meta = _store_meta()
        current = _store_lock_state(meta, chat_id)

        if current and current.get("device") != device_id and not force:
            return JSONResponse({"held_by": current.get("device"), "locked": True})

        meta["locks"][chat_id] = {"device": device_id, "ts": time.time()}
        _store_save_meta(meta)

    _store_publish({"chat": chat_id, "holder": device_id, "type": "lock"})

    return JSONResponse({"held_by": device_id, "locked": False})


async def store_unlock(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device_id = str(body.get("device") or "")
    chat_id = str(body.get("chat") or "")

    with _SYNC_LOCK:
        meta = _store_meta()
        lock = meta["locks"].get(chat_id)

        if lock and lock.get("device") == device_id:
            meta["locks"].pop(chat_id, None)
            _store_save_meta(meta)

    _store_publish({"chat": chat_id, "holder": None, "type": "lock"})

    return JSONResponse({"released": True})


async def store_mutations(request: Request) -> JSONResponse:
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    device_id = str(body.get("device") or "")
    ops = body.get("ops") or []

    if not device_id or not isinstance(ops, list):
        return JSONResponse({"error": "device and ops required"}, status_code=400)

    try:
        # File IO and JSON of a large chat: keep it off the event loop so SSE,
        # health checks and other devices are not stalled behind one write.
        rev, changed = await asyncio.to_thread(_store_apply_mutations, device_id, ops)
    except PermissionError as exc:
        return JSONResponse({"error": str(exc), "locked": True}, status_code=409)

    with _SYNC_LOCK:
        meta = _store_meta()
        if device_id in meta["devices"]:
            meta["devices"][device_id]["last_seen"] = time.time()
            _store_save_meta(meta)

    _store_publish({"chats": changed, "rev": rev, "type": "mutation"})

    return JSONResponse({"changed": changed, "rev": rev})


async def store_client_log(request: Request) -> JSONResponse:
    """Errors the browser hits while syncing, kept where the operator can read them.

    Without this a failing pull is invisible: the client just stops updating and
    looks 'connected'. Bounded to the last 20 entries.
    """
    body = await _store_body(request)

    if body is None:
        return JSONResponse({"error": "expected JSON body"}, status_code=400)

    meta = _store_meta()
    logs = meta.setdefault("client_logs", [])
    logs.append(
        {
            "device": str(body.get("device") or "")[:80],
            "where": str(body.get("where") or "")[:80],
            "message": str(body.get("message") or "")[:500],
            "ts": time.time(),
        }
    )
    meta["client_logs"] = logs[-20:]
    _store_save_meta(meta)

    return JSONResponse({"ok": True})


async def store_snapshot(request: Request) -> JSONResponse:
    """One page of changes, bounded by SIZE not count.

    A device that resyncs from zero asks for the whole store; the page carries
    at most `max_bytes` of payload plus `has_more`, so the client strides. The
    byte budget counts what is really sent (the old one capped every chat at
    64 KB, so a 50 MB page was possible).
    """
    try:
        since = int(request.query_params.get("since") or 0)
        max_bytes = int(request.query_params.get("max_bytes") or 32_000_000)
        after_raw = request.query_params.get("after") or ""
        after_rev = int(after_raw) if after_raw.isdigit() else 0
    except ValueError:
        return JSONResponse({"error": "since/max_bytes must be integers"}, status_code=400)

    device = str(request.query_params.get("device") or "")
    payload = await asyncio.to_thread(_store_snapshot_build, since, max_bytes, after_rev, device)

    return JSONResponse(payload)


async def store_events(request: Request):
    """SSE stream: every write, lock change and device heartbeat lands here."""
    queue: asyncio.Queue = asyncio.Queue()

    async def generator():
        _store_subscribers.append(queue)

        try:
            yield "event: ready\ndata: {}\n\n"

            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=20)
                    yield f"data: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            if queue in _store_subscribers:
                _store_subscribers.remove(queue)

    return StreamingResponse(generator(), media_type="text/event-stream")

