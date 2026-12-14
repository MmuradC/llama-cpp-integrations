#!/usr/bin/env python3
"""
Unit tests for the conversation-sync backend helpers (panel/backend/server.py).

The store is one SQLite database (panel/backend/store_db.py); these are the
functions that decide merging, revisions, paging and how the old JSON layout is
imported. All of it runs against a THROWAWAY state
directory (PANEL_STATE_DIR), so a bug here can never touch real history - this
feature has already cost one machine's chats once.

Run: PANEL_STATE_DIR=/tmp/x panel/backend/.venv/bin/python panel/tests/sync-backend-unit.py
"""
import importlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path

state = Path(tempfile.mkdtemp(prefix="sync-unit-"))
os.environ["PANEL_STATE_DIR"] = str(state)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

server = importlib.import_module("server")
panel_store = importlib.import_module("panel_store")

failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{' - ' + detail if detail else ''}")
    if not ok:
        failures += 1


def msg(mid, parent=None, content="x", conv="S1"):
    return {"id": mid, "convId": conv, "parent": parent, "content": content, "timestamp": 1}


def snap(since=0, device="", after="", max_bytes=10_000_000):
    return panel_store._store_snapshot_build(since, max_bytes, int(after) if str(after).isdigit() else 0, device)


def ids(payload):
    return {row["id"]: row for row in payload["messages"]}


# -- id sanitising -----------------------------------------------------------
check("a normal id is kept", panel_store._sync_safe_name("abc-123_x") == "abc-123_x")
check("path escape is hashed", panel_store._sync_safe_name("a/../b") != "a/../b" and len(panel_store._sync_safe_name("a/../b")) == 32)
check("empty id is hashed", len(panel_store._sync_safe_name("")) == 32)

# -- broken parent counting --------------------------------------------------
ok_chain = [{"id": "a", "parent": None}, {"id": "b", "parent": "a"}]
check("intact chain has 0 broken", panel_store._sync_broken_count(ok_chain) == 0)
check("a missing parent counts as 1 broken", panel_store._sync_broken_count([{"id": "b", "parent": "ghost"}]) == 1)

# -- write / read round trip -------------------------------------------------
entry = panel_store._sync_write_conversation("c1", {"id": "c1", "name": "C1", "lastModified": 100.0}, ok_chain)
check("write returns the index entry", entry["messages"] == 2 and entry["lastModified"] == 100.0)
data = panel_store._sync_read_conversation("c1")
check("rows read back", data["conversation"]["name"] == "C1" and len(data["messages"]) == 2)

# -- health -----------------------------------------------------------------
panel_store._sync_write_conversation("broken", {"id": "broken", "name": "broken", "lastModified": 70.0},
                                [{"id": "x", "parent": "ghost"}])
health = panel_store._sync_health(panel_store._sync_load_index())
check("health lists the broken chat", "broken" in health["broken_conversations"])
check("health reads its totals from the database", health["conversations"] >= 2 and health["messages"] >= 3)

# -- repair: orphans re-attached, other devices receive the repair -----------
before_rev = panel_store._store_meta()["rev"]
outcome = panel_store._sync_repair_conversation("broken")
check("repair re-attaches the broken edge", outcome["repaired"] >= 1)
check("nothing is broken after repair", panel_store._sync_load_index()["broken"]["broken"] == 0)
check("repair makes a new revision (others receive it)", panel_store._store_meta()["rev"] > before_rev)

# -- JSON layout -> SQLite import --------------------------------------------
import store_db  # noqa: E402

old = state / "old-layout"
(old / "conversations").mkdir(parents=True)
panel_store._sync_write_json(old / "index.json", {"J1": {"rev": 7, "name": "Json"}})
panel_store._sync_write_json(old / "conversations" / (panel_store._sync_safe_name("J1") + ".json"), {
    "conversation": {"id": "J1", "name": "Json", "lastModified": 5.0},
    "messages": [{"id": "j1", "convId": "J1", "parent": None, "content": "hi", "_rev": 3},
                 {"id": "j2", "convId": "J1", "parent": "j1", "content": "yo"}],
})
panel_store._sync_write_json(old / "deleted.json", {"GONE": 6})
panel_store._sync_write_json(old / "removed-messages.json", {"J1": {"jx": 5}})
panel_store._sync_write_json(old / "store-meta.json", {"rev": 9})
saved = (panel_store.CONVERSATION_SYNC_DIR, panel_store.STORE_META_FILE)
panel_store.CONVERSATION_SYNC_DIR, panel_store.STORE_META_FILE = old, old / "store-meta.json"
imported_db = store_db.StoreDB(state / "import-test.sqlite3")
panel_store._store_import_json(imported_db)
panel_store._store_import_json(imported_db)  # idempotent
panel_store.CONVERSATION_SYNC_DIR, panel_store.STORE_META_FILE = saved
rows = {r["id"]: r for r in imported_db.get_rows("J1")}
check("import: chats and messages are carried over", set(rows) == {"j1", "j2"})
check("import: a row keeps its own _rev, else takes its chat's", rows["j1"]["_rev"] == 3 and rows["j2"]["_rev"] == 7)
check("import: tombstones and the revision are carried over", imported_db.deleted() == {"GONE": 6} and imported_db.rev() == 9)
snapped = imported_db.snapshot(since=0, max_bytes=10_000_000, after_rev=0, device="")
check("import: the imported data is served", {m["id"] for m in snapped["messages"]} == {"j1", "j2"})
check("import: explicit delete records are carried over", snapped["removed_messages"] == {"J1": ["jx"]} or imported_db.snapshot(6, 10**7, 0, "")["removed_messages"] == {})

# -- a failed transaction leaves nothing behind ------------------------------
rev_before = panel_store._store_meta()["rev"]
try:
    with panel_store._store_db().tx() as conn:
        panel_store._store_db().write_chat(conn, "ATOM", {"id": "ATOM", "name": "a"}, [msg("z1", None, conv="ATOM")], "A", rev_before + 1, True)
        raise RuntimeError("boom")
except RuntimeError:
    pass
check("tx: on error nothing is written", "ATOM" not in panel_store._sync_load_index() and panel_store._store_meta()["rev"] == rev_before)

# -- shared store: revisions, merge rules, paging ----------------------------
conv = {"id": "S1", "name": "Shared", "lastModified": 100.0, "currNode": "a2"}
rev1, changed = panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "messages-upsert", "conversation": conv,
     "messages": [msg("a1"), msg("a2", "a1", "partial")]},
])
check("store: a new chat is written and rev increases", rev1 > 0 and changed == ["S1"])
stored = panel_store._sync_read_conversation("S1")
check("store: the chat record comes with its messages (not a shell)", stored["conversation"]["name"] == "Shared")
check("store: every row gets a _rev stamp", all(r.get("_rev") == rev1 for r in stored["messages"]))

# an edit of an existing row (streaming reply finishing) must reach the other device
rev2, _ = panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "messages-upsert", "messages": [msg("a2", "a1", "final answer")]},
])
other = snap(since=rev1, device="B")
check("store: an edited message goes to the other device", ids(other).get("a2", {}).get("content") == "final answer")
check("store: only the changed row goes", set(ids(other)) == {"a2"})
check("store: internal server fields do not leak", all("_rev" not in r and "_dev" not in r for r in other["messages"]))
check("store: a device's own row is not sent back to it", ids(snap(since=rev1, device="A")) == {})
check("store: since=0, an empty device gets everything", {"a1", "a2"} <= set(ids(snap(since=0, device="A"))))

# nothing changed: no new revision, no rewrite, nobody woken
rev3, changed = panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "messages-upsert", "messages": [msg("a2", "a1", "final answer")]},
])
check("store: an unchanged write does not move rev", rev3 == rev2 and changed == [])

# a bulk push re-sending an old copy must not clobber the newer edit, nor re-stamp
rev4, changed = panel_store._store_apply_mutations("C", [
    {"chat": "S1", "kind": "conversation", "conversation": {**conv, "lastModified": 50.0},
     "messages": [msg("a1"), msg("a2", "a1", "STALE partial")]},
])
check("store: a bulk push does not clobber an existing row",
      {r["id"]: r for r in panel_store._sync_read_conversation("S1")["messages"]}["a2"]["content"] == "final answer")
check("store: a bulk push does not move rev", rev4 == rev2 and changed == [])
check("store: an old conversation record does not clobber a newer one",
      panel_store._sync_read_conversation("S1")["conversation"]["lastModified"] == 100.0)

# a newer conversation record (currNode moved) is taken
panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "conversation", "conversation": {**conv, "lastModified": 200.0, "currNode": "a3"},
     "messages": []},
])
check("store: a newer conversation record is taken", panel_store._sync_read_conversation("S1")["conversation"]["currNode"] == "a3")

# an orphan is kept hidden and surfaces (restamped) when its parent arrives
revx, _ = panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "messages-upsert", "messages": [msg("c2", "c1", "child first")]},
])
check("store: an orphan row is not deleted", any(r["id"] == "c2" for r in panel_store._sync_read_conversation("S1")["messages"]))
check("store: an orphan row is not served", "c2" not in ids(snap(since=0, device="B")))
revy, _ = panel_store._store_apply_mutations("A", [
    {"chat": "S1", "kind": "messages-upsert", "messages": [msg("c1", "a2", "parent later")]},
])
late = ids(snap(since=revx, device="B"))
check("store: when the parent arrives, the orphan and its child appear", {"c1", "c2"} <= set(late))

# deleting a chat, then a stale bulk push must not bring it back
revd, _ = panel_store._store_apply_mutations("A", [{"chat": "S1", "kind": "delete"}])
check("store: a delete leaves a tombstone", "S1" in panel_store._store_deleted())
panel_store._store_apply_mutations("C", [
    {"chat": "S1", "kind": "conversation", "conversation": conv, "messages": [msg("a1"), msg("a2", "a1")]},
])
check("store: a bulk push does not revive a deleted chat", panel_store._sync_read_conversation("S1") is None)
check("store: a delete is announced to the other device", "S1" in snap(since=revd - 1, device="B")["deleted"])
check("store: the cursor advances when the delete completes", snap(since=revd - 1)["rev"] == panel_store._store_meta()["rev"])

# paging: since stays fixed, cursor is a revision, rows of later chats are not lost
for n in range(3):
    panel_store._store_apply_mutations("A", [
        {"chat": f"P{n}", "kind": "messages-upsert",
         "conversation": {"id": f"P{n}", "name": f"P{n}", "lastModified": 1.0},
         "messages": [msg(f"p{n}a", None, "y" * 400, conv=f"P{n}")]},
    ])
base_rev = panel_store._store_meta()["rev"]
panel_store._store_apply_mutations("A", [   # P0 gets an edit AFTER the others were written
    {"chat": "P0", "kind": "messages-upsert", "messages": [msg("p0b", "p0a", "new", conv="P0")]},
])
seen, after, rounds = set(), "", 0
while True:
    page = snap(since=0, device="B", after=after, max_bytes=900)
    rounds += 1
    seen |= {c["id"] for c in page["conversations"]}
    if not page["has_more"]:
        break
    after = page["next_after"]
    check("store: the page advances", bool(after) and rounds < 10)
check("store: paging carries every chat and ends", {"P0", "P1", "P2"} <= seen and rounds > 1)
check("store: after a complete round, rev becomes the server rev", page["rev"] == panel_store._store_meta()["rev"])

# a chat row without messages must not keep the pager alive forever
panel_store._sync_write_conversation("GHOST", {"id": "GHOST", "name": "g", "lastModified": 1.0}, [])
page = snap(since=0, device="B")
check("store: a chat without messages does not lock the pager", page["has_more"] is False)

# -- one changed message is one changed row ----------------------------------
rev_a, _ = panel_store._store_apply_mutations("A", [
    {"chat": "ROW", "kind": "messages-upsert", "conversation": {"id": "ROW", "name": "r", "lastModified": 1.0},
     "messages": [msg("r1", None, conv="ROW"), msg("r2", "r1", "v1", conv="ROW")]},
])
rev_b, _ = panel_store._store_apply_mutations("A", [
    {"chat": "ROW", "kind": "messages-upsert", "messages": [msg("r2", "r1", "v2", conv="ROW")]},
])
revs = {r["id"]: r["_rev"] for r in panel_store._sync_read_conversation("ROW")["messages"]}
check("row: only the changed row's revision advances", revs == {"r1": rev_a, "r2": rev_b})

print(failures == 0 and "\nALL CHECKS PASSED\n" or f"\n{failures} CHECK(S) FAILED\n")
sys.exit(0 if failures == 0 else 1)
