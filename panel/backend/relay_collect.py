"""Turn an OpenAI-style SSE stream into one chat.completion object.

The remote relay always streams: the web UI asks for `stream: true`, and the
upstream request is built that way too. A client that sends `stream: false` (any
script, SDK or health check that follows the OpenAI default) got an SSE body it
could not parse. `collect_sse` folds the stream back into the single JSON reply
such a client expects.
"""
from __future__ import annotations

import json
import time
from typing import AsyncIterable


class StreamError(Exception):
    """The upstream sent an error event instead of (or inside) the stream."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


async def _lines(chunks: AsyncIterable) -> AsyncIterable[str]:
    buffer = ""

    async for chunk in chunks:
        buffer += chunk.decode("utf-8", "replace") if isinstance(chunk, (bytes, bytearray)) else str(chunk)

        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            yield line.rstrip("\r")

    if buffer.strip():
        yield buffer.rstrip("\r")


async def collect_sse(chunks: AsyncIterable) -> dict:
    """Aggregate the stream into a `chat.completion` dict (raises StreamError)."""
    content: list[str] = []
    reasoning: list[str] = []
    tool_calls: dict[int, dict] = {}
    finish = None
    usage = None
    meta: dict = {}

    async for line in _lines(chunks):
        if not line.startswith("data:"):
            continue

        data = line[5:].strip()

        if data == "[DONE]":
            break

        try:
            event = json.loads(data)
        except ValueError:
            continue

        if not isinstance(event, dict):
            continue

        if event.get("error"):
            error = event["error"]
            message = error.get("message") if isinstance(error, dict) else str(error)

            raise StreamError(str(message or "upstream error"))

        for key in ("id", "model", "created", "system_fingerprint"):
            if event.get(key) is not None:
                meta.setdefault(key, event[key])

        if isinstance(event.get("usage"), dict):
            usage = event["usage"]

        for choice in event.get("choices") or []:
            delta = choice.get("delta") or {}

            if delta.get("content"):
                content.append(delta["content"])

            if delta.get("reasoning_content"):
                reasoning.append(delta["reasoning_content"])

            for call in delta.get("tool_calls") or []:
                slot = tool_calls.setdefault(
                    call.get("index", 0),
                    {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
                )

                if call.get("id"):
                    slot["id"] = call["id"]

                function = call.get("function") or {}

                if function.get("name"):
                    slot["function"]["name"] += function["name"]

                slot["function"]["arguments"] += function.get("arguments") or ""

            if choice.get("finish_reason"):
                finish = choice["finish_reason"]

    message: dict = {"role": "assistant", "content": "".join(content)}

    if reasoning:
        message["reasoning_content"] = "".join(reasoning)

    if tool_calls:
        message["tool_calls"] = [tool_calls[index] for index in sorted(tool_calls)]

    result = {
        "id": meta.get("id", ""),
        "object": "chat.completion",
        "created": meta.get("created", int(time.time())),
        "model": meta.get("model", ""),
        "choices": [{"index": 0, "message": message, "finish_reason": finish or ("tool_calls" if tool_calls else "stop")}],
    }

    if usage is not None:
        result["usage"] = usage

    return result
