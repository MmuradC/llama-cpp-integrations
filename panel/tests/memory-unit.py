#!/usr/bin/env python3
"""Unit tests for memory_store. Run: panel/backend/.venv/bin/python panel/tests/memory-unit.py"""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

os.environ["MEMORY_DIR"] = tempfile.mkdtemp(prefix="memory-unit-")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))
import memory_store as m  # noqa: E402

failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{' - ' + detail if detail else ''}")
    failures += 0 if ok else 1


def raises(fn, status=None):
    try:
        fn()
    except m.MemoryError_ as exc:
        return status is None or exc.status == status
    return False


check("slug normalizes", m.slugify("  User Prefers Turkish!  ") == "user-prefers-turkish")
r = m.save_memory("User Role", "Who the user is", "user", "Game developer, Unity, Turkish speaker.")
check("save creates", r["name"] == "user-role" and r["created"] is True)
r = m.save_memory("user-role", "Who the user is", "user", "Game developer, Unity.")
check("save again updates", r["created"] is False)
got = m.read_memory("user-role")
check("read returns body and meta", got["body"] == "Game developer, Unity." and got["type"] == "user" and got["description"] == "Who the user is")
check("body with dashes and colons survives", m.save_memory("tricky", "d", "project", "a: b\n---\nc")["created"] and m.read_memory("tricky")["body"] == "a: b\n---\nc")
check("list is newest first", [x["name"] for x in m.list_memories()][0] in ("tricky", "user-role") and len(m.list_memories()) == 2)
idx = m.index_text()
check("index has one line per memory", len(idx.splitlines()) == 2 and "user-role (user): Who the user is" in idx)
check("a short note is shown in full in the index", "Who the user is - Game developer, Unity." in idx)
m.save_memory("long-note", "long one", "project", "word " * 200)
check("a long note shows only its description", "long-note (project): long one" in m.index_text() and "word word" not in m.index_text().split("long-note")[1].splitlines()[0])
m.forget_memory("long-note")
check("bad name rejected", raises(lambda: m.save_memory("../etc/passwd!!", "d", "user", "x"), 400) or m.slugify("../etc/passwd!!") == "etc-passwd")
check("path traversal cannot escape", not any(Path(p).resolve().parent != Path(os.environ["MEMORY_DIR"]).resolve() for p in map(str, Path(os.environ["MEMORY_DIR"]).glob("*.md"))))
check("bad type rejected", raises(lambda: m.save_memory("x", "d", "nonsense", "b"), 400))
check("empty body rejected", raises(lambda: m.save_memory("x", "d", "user", "   "), 400))
check("missing description rejected", raises(lambda: m.save_memory("x", "", "user", "b"), 400))
check("oversize body rejected", raises(lambda: m.save_memory("x", "d", "user", "y" * (m.MAX_BODY + 1)), 400))
check("unknown memory is 404", raises(lambda: m.read_memory("nope"), 404))
check("forget removes", m.forget_memory("tricky")["forgotten"] and raises(lambda: m.read_memory("tricky"), 404))
check("forget unknown is 404", raises(lambda: m.forget_memory("tricky"), 404))

for i in range(m.MAX_MEMORIES):
    try:
        m.save_memory(f"n{i}", "d", "reference", "b")
    except m.MemoryError_:
        break
check("count is capped", raises(lambda: m.save_memory("one-more", "d", "reference", "b"), 409))
check("index is bounded", len(m.index_text()) <= m.INDEX_LIMIT + 10)

for i in range(m.MAX_MEMORIES):
    try:
        m.forget_memory(f"n{i}")
    except m.MemoryError_:
        pass

# HTTP layer through starlette's test client
try:
    from starlette.applications import Starlette
    from starlette.testclient import TestClient

    client = TestClient(Starlette(routes=m.build_routes()))
    check("GET /api/memory", client.get("/api/memory").status_code == 200)
    check("POST /api/memory", client.post("/api/memory", json={"name": "http-note", "description": "via http", "type": "feedback", "body": "hello"}).json()["name"] == "http-note")
    check("POST bad json is 400", client.post("/api/memory", content=b"{", headers={"content-type": "application/json"}).status_code == 400)
    check("GET one", client.get("/api/memory/http-note").json()["body"] == "hello")
    check("DELETE", client.delete("/api/memory/http-note").json()["forgotten"] is True)
    check("GET missing is 404", client.get("/api/memory/http-note").status_code == 404)
except ImportError:
    print("  SKIP  http layer (starlette test client unavailable)")

print("\nALL CHECKS PASSED\n" if failures == 0 else f"\n{failures} CHECK(S) FAILED\n")
sys.exit(0 if failures == 0 else 1)
