#!/usr/bin/env python3
"""Unit tests for relay_collect (SSE -> chat.completion). Standard library only.

Run: panel/backend/.venv/bin/python panel/tests/relay-collect-unit.py
"""
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))
import relay_collect  # noqa: E402

failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{' - ' + detail if detail else ''}")
    failures += 0 if ok else 1


def ev(**delta):
    return "data: " + json.dumps({"id": "c1", "model": "m", "created": 7, "choices": [{"index": 0, "delta": delta}]}) + "\n\n"


async def feed(parts):
    for part in parts:
        yield part


def run(parts):
    return asyncio.run(relay_collect.collect_sse(feed(parts)))


r = run([ev(role="assistant", content="", reasoning_content=""), ev(reasoning_content="think "), ev(content="Hel"), ev(content="lo"),
         "data: " + json.dumps({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 2}}) + "\n\n", "data: [DONE]\n\n"])
check("content and reasoning are merged", r["choices"][0]["message"]["content"] == "Hello" and r["choices"][0]["message"]["reasoning_content"] == "think ")
check("finish_reason and usage are carried over", r["choices"][0]["finish_reason"] == "stop" and r["usage"]["prompt_tokens"] == 5)
check("object type is chat.completion", r["object"] == "chat.completion" and r["id"] == "c1" and r["model"] == "m")

r = run([ev(tool_calls=[{"index": 0, "id": "t1", "function": {"name": "read_", "arguments": "{\"a\":"}}]),
         ev(tool_calls=[{"index": 0, "function": {"name": "file", "arguments": "1}"}}]),
         ev(tool_calls=[{"index": 1, "id": "t2", "function": {"name": "grep", "arguments": "{}"}}]), "data: [DONE]\n\n"])
calls = r["choices"][0]["message"]["tool_calls"]
check("tool calls are merged by index", [c["function"]["name"] for c in calls] == ["read_file", "grep"] and calls[0]["function"]["arguments"] == '{"a":1}')
check("with tool calls finish_reason is tool_calls", r["choices"][0]["finish_reason"] == "tool_calls")

whole = ev(content="split") + "data: [DONE]\n\n"
r = run([whole[:17].encode(), whole[17:].encode()])
check("split bytes are read correctly", r["choices"][0]["message"]["content"] == "split")

try:
    run([ev(content="x"), "data: " + json.dumps({"error": {"message": "rate limited"}}) + "\n\n"])
    check("an error event raises an exception", False)
except relay_collect.StreamError as exc:
    check("an error event raises an exception", "rate limited" in str(exc))

r = run([": keep-alive\n\n", "event: ping\n\n", ev(content="ok")])
check("comments and unknown lines are skipped", r["choices"][0]["message"]["content"] == "ok")
check("an empty stream gives an empty answer", run([])["choices"][0]["message"]["content"] == "")

print("\nALL CHECKS PASSED\n" if failures == 0 else f"\n{failures} CHECK(S) FAILED\n")
sys.exit(0 if failures == 0 else 1)
