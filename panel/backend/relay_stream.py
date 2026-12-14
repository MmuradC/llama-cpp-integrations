"""Bandwidth savers for the remote-model SSE relay (remote_chat_completions).

Why this exists: a fast hosted model emits one SSE event per token, each wrapped
in ~250 bytes of JSON envelope, and several chats stream at once over a single
modest uplink (the server reaches the browser over a lossy ~1.5 Mbit/s Tailscale
path). The streams outrun the link, megabytes pile up in kernel socket buffers
and every chat sits on "Processing..." for minutes. Two independent fixes:

* DeltaCoalescer - merges runs of plain-text delta chunks into one event, so
  the envelope is paid once per ~80 ms instead of once per token, and compacts
  the JSON (no spaces, UTF-8 instead of \\uXXXX escapes).
* gzip_stream / client_accepts_gzip - optional gzip of the whole stream with a
  sync flush after every event, so the browser still sees each event at once.

Both are conservative by construction: anything that is not a plain
content/reasoning_content delta (tool calls, role chunks, finish_reason, usage,
errors, [DONE]) is passed through untouched and in order, after first flushing
whatever text was being held back.

Environment:
    RELAY_COALESCE_MS   hold-back window, default 80; 0 disables coalescing
    RELAY_GZIP          set to 0 to never gzip
"""
from __future__ import annotations

import json
import os
import time
import zlib
from typing import AsyncIterator, Callable, Optional

try:
    COALESCE_S = max(0.0, float(os.environ.get("RELAY_COALESCE_MS", "80")) / 1000.0)
except ValueError:
    COALESCE_S = 0.08

COALESCE_MAX_CHARS = 8192
GZIP_ENABLED = os.environ.get("RELAY_GZIP", "1").strip() != "0"

_TEXT_KEYS = ("content", "reasoning_content")


def sse_bytes(obj: object) -> bytes:
    """One `data:` event, compact JSON. UTF-8 is legal in JSON and much smaller
    than \\uXXXX escapes for non-ASCII text (this panel's chats are Turkish)."""
    try:
        text = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
        return f"data: {text}\n\n".encode("utf-8")
    except (UnicodeEncodeError, ValueError):
        # a lone surrogate cannot be UTF-8 encoded; the ASCII form always can
        return ("data: " + json.dumps(obj, separators=(",", ":")) + "\n\n").encode("utf-8")


class DeltaCoalescer:
    """Holds back consecutive text-only delta chunks and emits them as one.

    Usage from an async generator:

        co = DeltaCoalescer()
        for out in co.feed(chunk): yield out       # parsed `data:` JSON
        out = co.flush()                           # before any other event
        co.empty / co.time_left()                  # to size the next wait
    """

    def __init__(
        self,
        window_s: float = COALESCE_S,
        max_chars: int = COALESCE_MAX_CHARS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.window_s = window_s
        self.max_chars = max_chars
        self._clock = clock
        self._reset()

    def _reset(self) -> None:
        self._tpl: Optional[dict] = None
        self._meta = None
        self._parts: dict[str, list[str]] = {k: [] for k in _TEXT_KEYS}
        self._present: set[str] = set()
        self._chars = 0
        self._since = 0.0

    @property
    def empty(self) -> bool:
        return self._tpl is None

    def time_left(self) -> float:
        """Seconds until the held-back text must go out (0 when nothing held)."""
        if self._tpl is None:
            return 0.0
        return max(0.0, self._since + self.window_s - self._clock())

    def due(self) -> bool:
        return self._tpl is not None and (
            self._chars >= self.max_chars or self.time_left() <= 0.0
        )

    @staticmethod
    def _classify(chunk: object):
        """(meta, delta) when `chunk` is a plain text delta, else None."""
        if not isinstance(chunk, dict) or "error" in chunk or chunk.get("usage"):
            return None
        choices = chunk.get("choices")
        if not (isinstance(choices, list) and len(choices) == 1 and isinstance(choices[0], dict)):
            return None
        choice = choices[0]
        if choice.get("finish_reason") is not None or choice.get("logprobs") is not None:
            return None
        if set(choice) - {"index", "delta", "finish_reason", "logprobs"}:
            return None
        delta = choice.get("delta")
        if not isinstance(delta, dict) or not delta or set(delta) - set(_TEXT_KEYS):
            return None
        if any(v is not None and not isinstance(v, str) for v in delta.values()):
            return None
        # everything outside choices/created must match for two chunks to merge
        meta = ({k: v for k, v in chunk.items() if k not in ("choices", "created")}, choice.get("index", 0))
        return meta, delta

    def _absorb(self, chunk: dict, meta, delta: dict) -> None:
        if self._tpl is None:
            self._tpl = chunk
            self._meta = meta
            self._since = self._clock()
        for key in _TEXT_KEYS:
            if key in delta:
                self._present.add(key)
                text = delta[key]
                if text:
                    self._parts[key].append(text)
                    self._chars += len(text)

    def feed(self, chunk: object) -> list[bytes]:
        """Offer one parsed chunk; returns the events that must be sent now."""
        out: list[bytes] = []
        info = self._classify(chunk) if self.window_s > 0 else None

        if info is None:
            held = self.flush()
            if held is not None:
                out.append(held)
            out.append(sse_bytes(chunk))
            return out

        meta, delta = info
        if self._tpl is not None:
            # a thinking token after answer text would reorder the two fields
            reorders = bool(delta.get("reasoning_content")) and bool(self._parts["content"])
            if meta != self._meta or reorders:
                held = self.flush()
                if held is not None:
                    out.append(held)

        self._absorb(chunk, meta, delta)
        if self.due():
            held = self.flush()
            if held is not None:
                out.append(held)
        return out

    def drain(self) -> list[bytes]:
        """flush() as a list, so callers can `for out in co.drain(): yield out`
        before any event that is not a mergeable delta."""
        held = self.flush()
        return [] if held is None else [held]

    def flush(self) -> Optional[bytes]:
        if self._tpl is None:
            return None
        merged = dict(self._tpl)
        choice = dict(self._tpl["choices"][0])
        choice["delta"] = {k: "".join(self._parts[k]) for k in _TEXT_KEYS if k in self._present}
        merged["choices"] = [choice]
        self._reset()
        return sse_bytes(merged)


def client_accepts_gzip(header: Optional[str]) -> bool:
    """True when an Accept-Encoding header allows gzip (q=0 means refused)."""
    if not GZIP_ENABLED or not header:
        return False
    for part in header.split(","):
        name, _, params = part.strip().partition(";")
        if name.strip().lower() not in ("gzip", "x-gzip"):
            continue
        q = 1.0
        for param in params.split(";"):
            key, _, value = param.strip().partition("=")
            if key.strip().lower() == "q":
                try:
                    q = float(value)
                except ValueError:
                    q = 0.0
        return q > 0.0
    return False


async def gzip_stream(source: AsyncIterator[bytes], level: int = 5) -> AsyncIterator[bytes]:
    """gzip an async byte stream, flushing after every item so a streaming
    client can decode each SSE event as soon as it arrives."""
    comp = zlib.compressobj(level, zlib.DEFLATED, 31)
    try:
        async for data in source:
            piece = comp.compress(data) + comp.flush(zlib.Z_SYNC_FLUSH)
            if piece:
                yield piece
        tail = comp.flush(zlib.Z_FINISH)
        if tail:
            yield tail
    finally:
        # stop the wrapped relay too (client went away / this generator closed)
        aclose = getattr(source, "aclose", None)
        if aclose is not None:
            await aclose()
