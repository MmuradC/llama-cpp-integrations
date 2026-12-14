"""SQLite storage for the shared conversation store.

The first version kept one JSON file per conversation. A streaming reply writes
the same message dozens of times, and every write read, merged and rewrote the
whole file (30 MB for the biggest chat), with the index, the revision counter
and the tombstones in separate files that a crash could leave disagreeing.

Here a message is a row. Changing one message writes one row; the revision
counter, the chats, the messages, the tombstones and the explicit deletions all
live in one database and change in one transaction.

Tables
------
kv        k -> v            ``rev`` (the store revision), ``imported_json``
chats     one row per chat  conversation record, revision of its last change
messages  one row per message, keyed (chat, id), with the revision that last
          changed it and the device that wrote it
deleted   chat -> revision of its deletion (a tombstone)
removed   (chat, message id) -> revision of an explicit single-message delete

Message bodies are stored as the app wrote them. ``_rev`` and ``_dev`` are
columns, never part of the body, so a client never sees or echoes them.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS chats (
    id            TEXT PRIMARY KEY,
    rev           INTEGER NOT NULL,
    conversation  TEXT NOT NULL,
    last_modified REAL NOT NULL DEFAULT 0,
    name          TEXT NOT NULL DEFAULT '',
    msg_count     INTEGER NOT NULL DEFAULT 0,
    bytes         INTEGER NOT NULL DEFAULT 0,
    broken        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_chats_rev ON chats(rev);
CREATE TABLE IF NOT EXISTS messages (
    chat   TEXT NOT NULL,
    id     TEXT NOT NULL,
    parent TEXT,
    rev    INTEGER NOT NULL,
    dev    TEXT,
    size   INTEGER NOT NULL DEFAULT 0,
    body   TEXT NOT NULL,
    PRIMARY KEY (chat, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_messages_chat_rev ON messages(chat, rev);
CREATE TABLE IF NOT EXISTS deleted (chat TEXT PRIMARY KEY, rev INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS removed (
    chat TEXT NOT NULL,
    id   TEXT NOT NULL,
    rev  INTEGER NOT NULL,
    PRIMARY KEY (chat, id)
) WITHOUT ROWID;
"""

_CHUNK = 400  # stays under SQLite's variable limit on old builds


def hidden_ids(parents: dict) -> set:
    """Messages that cannot be rendered yet: a missing ancestor hides the subtree.

    ``parents`` maps message id -> parent id. Hidden rows are kept and simply not
    served until their ancestor arrives; dropping them lost data whenever a child
    reached the store before its parent.
    """
    children: dict = {}
    hidden: set = set()
    frontier: list = []

    for mid, parent in parents.items():
        if parent:
            children.setdefault(parent, []).append(mid)

            if parent not in parents:
                hidden.add(mid)
                frontier.append(mid)

    while frontier:
        for child in children.get(frontier.pop(), ()):
            if child not in hidden:
                hidden.add(child)
                frontier.append(child)

    return hidden


def take_conversation(stored: dict | None, incoming: dict | None) -> dict:
    """The newer lastModified wins; a nameless stub always loses to a real record."""
    stored = stored or {}
    incoming = incoming or {}

    if not incoming:
        return stored

    if not stored:
        return incoming

    if float(incoming.get("lastModified") or 0) >= float(stored.get("lastModified") or 0):
        return incoming

    return stored


def _dumps(value) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


class StoreDB:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    # -- connection ----------------------------------------------------------
    def conn(self) -> sqlite3.Connection:
        if self._conn is None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None, timeout=30)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.executescript(SCHEMA)
            self._conn = conn

        return self._conn

    def close(self) -> None:
        with self.lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    @contextmanager
    def tx(self):
        """One write transaction; everything inside commits or none of it does."""
        with self.lock:
            conn = self.conn()
            conn.execute("BEGIN IMMEDIATE")

            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            else:
                conn.execute("COMMIT")

    # -- revision ------------------------------------------------------------
    def rev(self) -> int:
        with self.lock:
            row = self.conn().execute("SELECT v FROM kv WHERE k='rev'").fetchone()

        return int(row["v"]) if row else 0

    def _set_rev(self, conn, rev: int) -> None:
        conn.execute("INSERT INTO kv(k,v) VALUES('rev',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (str(rev),))

    def get_flag(self, key: str) -> str | None:
        with self.lock:
            row = self.conn().execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()

        return row["v"] if row else None

    def set_flag(self, conn, key: str, value: str) -> None:
        conn.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (key, value))

    # -- reads ---------------------------------------------------------------
    def chat_index(self) -> dict:
        with self.lock:
            rows = self.conn().execute(
                "SELECT id, rev, last_modified, name, msg_count, bytes, broken FROM chats"
            ).fetchall()

        return {
            row["id"]: {
                "broken": row["broken"],
                "bytes": row["bytes"],
                "lastModified": row["last_modified"],
                "messages": row["msg_count"],
                "name": row["name"],
                "rev": row["rev"],
            }
            for row in rows
        }

    def has_chat(self, chat: str) -> bool:
        with self.lock:
            return self.conn().execute("SELECT 1 FROM chats WHERE id=?", (chat,)).fetchone() is not None

    def get_conversation(self, chat: str) -> dict | None:
        with self.lock:
            row = self.conn().execute("SELECT conversation FROM chats WHERE id=?", (chat,)).fetchone()

        return json.loads(row["conversation"]) if row else None

    def get_rows(self, chat: str) -> list:
        """Every message row of a chat, with `_rev` and `_dev` re-attached."""
        with self.lock:
            rows = self.conn().execute(
                "SELECT rev, dev, body FROM messages WHERE chat=?", (chat,)
            ).fetchall()

        out = []

        for row in rows:
            body = json.loads(row["body"])
            body["_rev"] = row["rev"]

            if row["dev"] is not None:
                body["_dev"] = row["dev"]

            out.append(body)

        return out

    def deleted(self, since: int = 0) -> dict:
        with self.lock:
            rows = self.conn().execute("SELECT chat, rev FROM deleted WHERE rev>?", (since,)).fetchall()

        return {row["chat"]: row["rev"] for row in rows}

    def deleted_count(self) -> int:
        with self.lock:
            return self.conn().execute("SELECT COUNT(*) c FROM deleted").fetchone()["c"]

    def is_deleted(self, chat: str) -> bool:
        with self.lock:
            return self.conn().execute("SELECT 1 FROM deleted WHERE chat=?", (chat,)).fetchone() is not None

    def parents(self, conn, chat: str) -> dict:
        return {
            row["id"]: row["parent"]
            for row in conn.execute("SELECT id, parent FROM messages WHERE chat=?", (chat,))
        }

    # -- write helpers (call inside tx) --------------------------------------
    def _refresh(self, conn, chat: str, rev: int | None = None) -> None:
        """Recompute a chat's counters from its rows."""
        stats = conn.execute(
            "SELECT COUNT(*) c, COALESCE(SUM(size),0) s FROM messages WHERE chat=?", (chat,)
        ).fetchone()
        broken = len(hidden_ids(self.parents(conn, chat)))
        sql = "UPDATE chats SET msg_count=?, bytes=?, broken=?"
        args: list = [stats["c"], stats["s"], broken]

        if rev is not None:
            sql += ", rev=?"
            args.append(rev)

        conn.execute(sql + " WHERE id=?", (*args, chat))

    def _put_chat_row(self, conn, chat: str, conversation: dict, rev: int) -> None:
        conn.execute(
            "INSERT INTO chats(id, rev, conversation, last_modified, name) VALUES(?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET rev=excluded.rev, conversation=excluded.conversation, "
            "last_modified=excluded.last_modified, name=excluded.name",
            (
                chat,
                rev,
                _dumps(conversation),
                float(conversation.get("lastModified") or 0),
                str(conversation.get("name") or "")[:120],
            ),
        )

    def write_chat(
        self,
        conn,
        chat: str,
        conversation: dict | None,
        rows: list,
        device: str,
        stamp: int,
        replace_existing: bool,
    ) -> tuple[int, bool]:
        """Merge rows and the conversation record into a chat.

        Returns (rows changed, whether the chat was written at all). A row is
        written when it is new, or when it differs from the stored one and
        `replace_existing` is set; bulk pushes (replace_existing False) can never
        overwrite a newer edit. A change moves the row's `rev` to `stamp`; rows
        that did not change keep theirs, so re-sending a chat is free.
        """
        before = self.parents(conn, chat)
        hidden_before = hidden_ids(before)
        existing: dict = {}
        wanted = [row["id"] for row in rows if isinstance(row.get("id"), str)]

        for start in range(0, len(wanted), _CHUNK):
            part = wanted[start : start + _CHUNK]
            marks = ",".join("?" * len(part))

            for found in conn.execute(
                f"SELECT id, body FROM messages WHERE chat=? AND id IN ({marks})", (chat, *part)
            ):
                existing[found["id"]] = found["body"]

        changed: set = set()
        after = dict(before)

        for row in rows:
            mid = row.get("id")

            if not isinstance(mid, str):
                continue

            clean = {k: v for k, v in row.items() if k not in ("_rev", "_dev")}
            body = _dumps(clean)

            if mid in existing:
                if not replace_existing or json.loads(existing[mid]) == clean:
                    continue

            conn.execute(
                "INSERT INTO messages(chat, id, parent, rev, dev, size, body) VALUES(?,?,?,?,?,?,?) "
                "ON CONFLICT(chat, id) DO UPDATE SET parent=excluded.parent, rev=excluded.rev, "
                "dev=excluded.dev, size=excluded.size, body=excluded.body",
                (chat, mid, clean.get("parent"), stamp, device, len(body), body),
            )
            after[mid] = clean.get("parent")
            changed.add(mid)

        # A parent that just arrived connects rows that were hidden until now;
        # those rows are new to every device, so they get the current stamp.
        newly_visible = [mid for mid in hidden_before - hidden_ids(after) if mid not in changed]

        for start in range(0, len(newly_visible), _CHUNK):
            part = newly_visible[start : start + _CHUNK]
            marks = ",".join("?" * len(part))
            conn.execute(f"UPDATE messages SET rev=? WHERE chat=? AND id IN ({marks})", (stamp, chat, *part))

        stored = self._stored_conversation(conn, chat)
        merged_conversation = take_conversation(stored, conversation)

        if not merged_conversation.get("id"):
            merged_conversation = {**merged_conversation, "id": chat}

        conversation_changed = merged_conversation != (stored or {})
        touched = len(changed) + len(newly_visible)

        if touched == 0 and not conversation_changed and stored is not None:
            return 0, False

        self._put_chat_row(conn, chat, merged_conversation, stamp)
        self._refresh(conn, chat)
        self._set_rev(conn, stamp)

        return touched, True

    def _stored_conversation(self, conn, chat: str) -> dict | None:
        row = conn.execute("SELECT conversation FROM chats WHERE id=?", (chat,)).fetchone()

        return json.loads(row["conversation"]) if row else None

    def delete_chat(self, conn, chat: str, stamp: int) -> None:
        conn.execute("DELETE FROM messages WHERE chat=?", (chat,))
        conn.execute("DELETE FROM chats WHERE id=?", (chat,))
        conn.execute("DELETE FROM removed WHERE chat=?", (chat,))
        conn.execute(
            "INSERT INTO deleted(chat, rev) VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET rev=excluded.rev",
            (chat, stamp),
        )
        self._set_rev(conn, stamp)

    def clear_tombstone(self, conn, chat: str) -> None:
        conn.execute("DELETE FROM deleted WHERE chat=?", (chat,))

    def delete_messages(self, conn, chat: str, ids: set, stamp: int) -> bool:
        """Drop exactly these ids and remember them as explicit removals."""
        present = []

        for start in range(0, len(ids), _CHUNK):
            part = list(ids)[start : start + _CHUNK]
            marks = ",".join("?" * len(part))
            present += [
                row["id"]
                for row in conn.execute(f"SELECT id FROM messages WHERE chat=? AND id IN ({marks})", (chat, *part))
            ]

        if not present:
            return False

        for start in range(0, len(present), _CHUNK):
            part = present[start : start + _CHUNK]
            marks = ",".join("?" * len(part))
            conn.execute(f"DELETE FROM messages WHERE chat=? AND id IN ({marks})", (chat, *part))

        for mid in ids:
            conn.execute(
                "INSERT INTO removed(chat, id, rev) VALUES(?,?,?) "
                "ON CONFLICT(chat, id) DO UPDATE SET rev=excluded.rev",
                (chat, mid, stamp),
            )

        self._refresh(conn, chat, rev=stamp)
        self._set_rev(conn, stamp)

        return True

    def replace_chat(self, conn, chat: str, conversation: dict, rows: list, device: str, stamp: int) -> None:
        """Rewrite a whole chat (repair, imports of a known-good copy)."""
        conn.execute("DELETE FROM messages WHERE chat=?", (chat,))

        for row in rows:
            clean = {k: v for k, v in row.items() if k not in ("_rev", "_dev")}
            body = _dumps(clean)
            conn.execute(
                "INSERT INTO messages(chat, id, parent, rev, dev, size, body) VALUES(?,?,?,?,?,?,?)",
                (chat, clean["id"], clean.get("parent"), int(row.get("_rev") or stamp), row.get("_dev") or device, len(body), body),
            )

        self._put_chat_row(conn, chat, conversation, stamp)
        self._refresh(conn, chat)
        self._set_rev(conn, max(stamp, self.rev()))

    def import_chat(self, conn, chat: str, conversation: dict, rows: list, rev: int) -> None:
        """Bulk import from the JSON store: rows keep their own `_rev`/`_dev`,
        defaulting to the chat's revision."""
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                continue

            clean = {k: v for k, v in row.items() if k not in ("_rev", "_dev")}
            body = _dumps(clean)
            conn.execute(
                "INSERT OR REPLACE INTO messages(chat, id, parent, rev, dev, size, body) VALUES(?,?,?,?,?,?,?)",
                (chat, clean["id"], clean.get("parent"), int(row.get("_rev") or rev), row.get("_dev"), len(body), body),
            )

        self._put_chat_row(conn, chat, conversation, rev)
        self._refresh(conn, chat)

    def import_state(self, conn, rev: int, deleted: dict, removed: dict) -> None:
        for chat, drev in deleted.items():
            conn.execute(
                "INSERT OR REPLACE INTO deleted(chat, rev) VALUES(?,?)", (chat, int(drev))
            )

        for chat, items in removed.items():
            for mid, mrev in (items or {}).items():
                conn.execute(
                    "INSERT OR REPLACE INTO removed(chat, id, rev) VALUES(?,?,?)", (chat, mid, int(mrev))
                )

        top = conn.execute("SELECT COALESCE(MAX(rev),0) m FROM chats").fetchone()["m"]
        self._set_rev(conn, max(int(rev), int(top)))

    # -- snapshot ------------------------------------------------------------
    def snapshot(self, since: int, max_bytes: int, after_rev: int, device: str) -> dict:
        """One page of changes.

        `since` is the cursor the client last COMPLETED and stays fixed for the
        whole round; `after_rev` is where this round stopped. Rows are filtered on
        `since` throughout: advancing it between pages hid rows of every chat that
        had not been served yet. The budget counts what is really sent.
        """
        with self.lock:
            conn = self.conn()
            server_rev = self.rev()
            floor = max(since, after_rev)
            chats = conn.execute(
                "SELECT id, rev, conversation FROM chats WHERE rev>? ORDER BY rev", (floor,)
            ).fetchall()
            conversations: list = []
            messages: list = []
            removed_messages: dict = {}
            budget = 0
            consumed = 0
            last_rev = after_rev

            for chat in chats:
                chat_id = chat["id"]
                hidden = hidden_ids(self.parents(conn, chat_id))

                if since == 0:
                    found = conn.execute("SELECT id, size, body FROM messages WHERE chat=?", (chat_id,)).fetchall()
                else:
                    found = conn.execute(
                        "SELECT id, size, body FROM messages WHERE chat=? AND rev>? AND (dev IS NULL OR dev!=?)",
                        (chat_id, since, device),
                    ).fetchall()

                rows = [row for row in found if row["id"] not in hidden]
                size = sum(row["size"] for row in rows)

                # always take at least one chat, however big it is
                if consumed and budget + size > max_bytes:
                    break

                consumed += 1
                last_rev = chat["rev"]
                budget += size
                conversations.append(json.loads(chat["conversation"]))
                messages.extend(json.loads(row["body"]) for row in rows)

                gone = [
                    row["id"]
                    for row in conn.execute("SELECT id FROM removed WHERE chat=? AND rev>?", (chat_id, since))
                ]

                if gone:
                    removed_messages[chat_id] = sorted(gone)

            has_more = consumed < len(chats)

            return {
                "conversations": conversations,
                "deleted": self.deleted(since),
                "has_more": has_more,
                "messages": messages,
                # a revision number, not a chat id: a chat rewritten between two
                # pages moves in the list, and an id cursor skipped what followed
                "next_after": str(last_rev) if has_more else "",
                "removed_messages": removed_messages,
                # the cursor only advances when the round is complete
                "rev": since if has_more else server_rev,
                "server_rev": server_rev,
            }
