"""The remote-model relay: /v1/chat/completions for provider models, with retries and streaming."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sys
import time
import traceback
import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
import providers_other  # noqa: E402
import relay_stream  # noqa: E402
import relay_collect  # noqa: E402

from panel_catalogs import (
    _evren_text_only,
    _resolve_registered_model,
)
from panel_core import (
    PROVIDERS,
)
from panel_model_info import (
    _context_limit_for,
    _context_window,
    _parse_token_limit_error,
    _record_context_limit,
)
from panel_uploads import (
    UPLOAD_DIR,
)
from panel_usage import (
    _USAGE_RECORDERS,
    _record_openrouter_spend,
)


def _openai_error(message: str, status: int) -> JSONResponse:
    return JSONResponse({"error": {"message": message, "type": "invalid_request_error", "code": None}}, status_code=status)


def _enrich_error_message(error_body: bytes) -> bytes:
    """OpenRouter's own top-level error.message is frequently a useless
    boilerplate string ("Provider returned error") while the actual reason
    sits one level down in error.metadata.raw - and the web UI's error
    dialog only ever displays error.message. Promote the real detail up so
    the dialog shows something a human can act on. Falls back to the
    original bytes untouched on any parse surprise (unknown shape, NIM's
    already-direct error.message, non-JSON body, etc.)."""
    try:
        parsed = json.loads(error_body)
        err = parsed["error"]
        raw = err.get("metadata", {}).get("raw")
        if isinstance(raw, str) and raw.strip():
            message = raw.strip()
            retry_after = err.get("metadata", {}).get("retry_after_seconds")
            if isinstance(retry_after, (int, float)):
                message += f" (retry in {retry_after:g}s)"
            err["message"] = message
            return json.dumps(parsed).encode()
    except Exception:
        pass
    return error_body


# Forwarded as sent by the client; other fields (e.g. timings_per_token) are dropped, not passed to OpenRouter.
# "tools" lets an OpenRouter model call the same MCP tools as a local one. Messages are forwarded as-is elsewhere.
_NO_REASONING_FIELD = frozenset({"groq", "sambanova", "cerebras"})


_PASSTHROUGH_FIELDS = ("temperature", "top_p", "max_tokens", "presence_penalty", "frequency_penalty", "stop", "tools")


def _stable_conversation_session_id(messages: list) -> str:
    """A stable-per-conversation id, derived rather than passed in: the web
    UI's own /v1/chat/completions body has no conversation-id field to reuse
    (that only lives in the browser URL, which never reaches this backend),
    and every message in a conversation resends the full history including
    message [0] unchanged, so hashing it gives the same id on every turn of
    the same conversation without any frontend wiring. Required by OpenCode
    Go specifically (see PROVIDERS["opencode"]'s caller) - its docs
    (opencode.ai/docs/go/#where-can-i-use-it) ask for "a stable session ID
    ... for each conversation so we can optimize routing and prompt caching"
    and reject requests missing the header outright, not just deprioritize
    them."""
    first = messages[0] if messages else {}
    return hashlib.sha256(json.dumps(first, sort_keys=True).encode()).hexdigest()[:32]


def _sanitize_history(messages: list) -> list:


    """Repairs the two history shapes Console Go's strict models hard-reject
    (kimi-k2.7-code, observed 2026-09-16 on a 569-message conversation that
    glm-5.3-flash accepted, so this is about strictness, not corruption by us):

    - an assistant message whose content is empty and carries no tool_calls -
      the residue of a generation that was cut off by an upstream error and
      saved as an empty reply (Go answers: "the message at position N with
      role 'assistant' must not be empty");
    - an assistant message holding tool_calls that were never answered by
      tool messages before the next assistant turn ("tool_call_ids did not
      have response messages: read_file:180").

    Everything else passes through byte-for-byte. An assistant left with
    nothing but unanswered calls is dropped only if its content is empty too,
    so a real assistant turn is never thrown away - its tool_calls field is
    just stripped, which is exactly what the error is asking for.
    Returns a NEW list; the caller compares against the original to decide
    whether a retry would change anything at all.
    """

    out: list = []
    i = 0
    n = len(messages)
    while i < n:
        m = messages[i]
        i += 1
        if not isinstance(m, dict):

            out.append(m)
            continue

        role = m.get("role")
        content = m.get("content")
        empty = content is None or (isinstance(content, str) and not str(content).strip())
        calls = m.get("tool_calls") if role == "assistant" else None

        # Case 1: plain empty assistant reply, nothing usable in it.
        if role == "assistant" and empty and not (isinstance(calls, list) and bool(calls)):
            continue

        # Case 2: assistant with tool_calls - pair them against the tool run
        # that immediately follows (upstream accepts nothing else).
        if role == "assistant" and isinstance(calls, list) and bool(calls):
            j = i
            answered: set[str] = set()
            while j < n and isinstance(messages[j], dict) and messages[j].get("role") == "tool":
                tid = messages[j].get("tool_call_id")
                if tid is not None:
                    answered.add(str(tid))
                j += 1

            def _cid(c: object) -> str:
                return str(c.get("id")) if isinstance(c, dict) and c.get("id") is not None else ""

            all_ids = {_cid(c) for c in calls if _cid(c)}
            kept_ids = {i_ for i_ in all_ids if i_ in answered}
            tool_block = [t for t in messages[i:j] if isinstance(t, dict) and str(t.get("tool_call_id")) in kept_ids]

            if kept_ids == all_ids:
                # untouched pair - append verbatim, tool run included
                out.append(m)
                out.extend(messages[i:j])
            elif kept_ids:
                out.append({**m, "tool_calls": [c for c in calls if _cid(c) in kept_ids]})
                out.extend(tool_block)
            elif not empty:
                # still a real assistant turn; drop the unanswered field only
                out.append({k: v for k, v in m.items() if k != "tool_calls"})
            i = j  # the tool block is either consumed or intentionally dropped
            continue

        out.append(m)
    return out


# Extra headers per provider, beyond Authorization/Content-Type. A lookup, so a new provider does not touch the main body.
def _extra_headers(provider: str, messages: list) -> dict:
    if provider == "opencode":
        return {
            "x-opencode-session": _stable_conversation_session_id(messages),
            # OpenCode asks clients to send an identifying user agent, not a generic HTTP library name.
            "User-Agent": "llama-cpp-panel/1.0 (+https://github.com/MmuradC/llama-cpp-integrations)",
        }
    return {}


# Providers disagree on empty assistant messages: Console Go answers 400, glm accepts them.
# They come from interrupted generations. Fill them with a space in the outgoing copy only; the saved history is untouched.
# Empty user messages are not touched.
def _sanitize_messages(messages: list) -> list:
    cleaned = []
    for msg in messages:
        if (
            isinstance(msg, dict)
            and msg.get("role") == "assistant"
            and isinstance(msg.get("content"), str)
            and not msg["content"].strip()
        ):
            msg = {**msg, "content": " "}
        cleaned.append(msg)
    return cleaned


# Seconds of provider silence before an SSE keepalive, if the client set no interval. Keep it under a proxy's idle timeout (30-60 s).
_RELAY_PING_DEFAULT_S = 15.0


def _relay_ping_interval(body: dict) -> float:
    """How long the relay may let an upstream go quiet before it pings.

    llama-server's own local-generate path pings silent streams with an
    empty SSE comment every `sse_ping_interval` seconds (see
    server-context.cpp), and the web UI asks for one second because its
    stream reader treats a few quiet seconds as a dead socket - a tab
    returning to the foreground then cancels a perfectly healthy stream.
    A proxied remote model gets no pings from any of that: the router's
    proxy relays bytes verbatim and this relay only ever forwarded what
    the provider sent, so a model that thinks for a while (or streams a
    long tool-call argument) looks dead to the browser. Honor the
    client's requested interval when it sent one, clamped so a silly
    value can't disable or flood the keepalive.
    """
    try:
        requested = float(body.get("sse_ping_interval"))
    except (TypeError, ValueError):
        requested = 0.0

    if requested <= 0:
        requested = _RELAY_PING_DEFAULT_S

    return max(1.0, min(requested, 60.0))


def _env_number(name: str, default: float, low: float, high: float) -> float:
    try:
        value = float(os.environ.get(name, default))
    except ValueError:
        return default
    return max(low, min(value, high))


# Connecting to a provider. On a lossy path some handshakes are late: about 1 in 5 on the reference server, a few after ~19.4 s.
# So one attempt waits long enough, and a request that never reached the provider is retried on a new connection.
# 11 attempts x (25 s + 1 s) stays under the browser's 300 s limit for response headers.
RELAY_CONNECT_TIMEOUT_S = _env_number("RELAY_CONNECT_TIMEOUT_S", 25.0, 1.0, 120.0)


RELAY_CONNECT_RETRIES = int(_env_number("RELAY_CONNECT_RETRIES", 10, 0, 30))


_RELAY_RETRY_DELAY_S = 1.0


_RELAY_CANCEL_POLL_S = 0.5


# Retry progress of requests waiting for a connection, keyed by the panel_request_id in the body. In memory; an entry lives as long as its attempt loop.
_relay_retries: dict[str, dict] = {}


# Ids the UI asked to stop (the Stop button), with the time they were asked.
_relay_cancelled: dict[str, float] = {}


class _RelayCancelled(Exception):
    pass


def _relay_request_id(value: object) -> str:
    return value if isinstance(value, str) and 0 < len(value) <= 64 else ""


async def relay_retry_status(request: Request) -> JSONResponse:
    state = _relay_retries.get(request.query_params.get("id", ""))
    return JSONResponse({"retrying": True, **state} if state else {"retrying": False})


async def relay_retry_cancel(request: Request) -> JSONResponse:
    request_id = _relay_request_id(request.query_params.get("id", ""))
    now = time.monotonic()
    for old, asked in list(_relay_cancelled.items()):
        if now - asked > 600:
            del _relay_cancelled[old]
    if request_id:
        _relay_cancelled[request_id] = now
    return JSONResponse({"ok": bool(request_id)})


async def _send_unless_abandoned(client, req, request: Request, request_id: str):
    """client.send() that is given up as soon as nobody wants the answer."""
    send = asyncio.ensure_future(client.send(req, stream=True))
    try:
        while True:
            done, _ = await asyncio.wait({send}, timeout=_RELAY_CANCEL_POLL_S)
            if done:
                return send.result()
            if request_id in _relay_cancelled or await request.is_disconnected():
                raise _RelayCancelled()
    finally:
        if not send.done():
            send.cancel()
            await asyncio.gather(send, return_exceptions=True)


class _SharedRelayClient:
    """The pooled client every relay request's first attempt goes through.

    The relay closes its client when a request ends; for the shared one that
    must not close the pool, so aclose() does nothing. Everything else is the
    wrapped httpx client's.
    """

    def __init__(self, inner: httpx.AsyncClient) -> None:
        self._inner = inner

    def __getattr__(self, name: str):
        return getattr(self._inner, name)

    async def aclose(self) -> None:
        return None


_relay_pool: tuple[object, _SharedRelayClient] | None = None


def _shared_relay_client() -> _SharedRelayClient:
    """One pooled client per event loop (a client is bound to the loop that
    first used it). Idle sockets expire after 20 s, under what providers keep."""
    global _relay_pool
    loop = asyncio.get_running_loop()
    if _relay_pool is None or _relay_pool[0] is not loop:
        inner = httpx.AsyncClient(
            timeout=httpx.Timeout(300.0, connect=RELAY_CONNECT_TIMEOUT_S),
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=8, keepalive_expiry=20.0),
        )
        _relay_pool = (loop, _SharedRelayClient(inner))
    return _relay_pool[1]


async def _relay_connect(fresh_request, request: Request, request_id: str, provider: str, model: str):
    """(client, response) for one upstream request, retrying failed attempts.

    A connect timeout or connect error means the provider never saw the request,
    so it is safe to repeat up to RELAY_CONNECT_RETRIES times. Anything else
    (a read timeout, a stray TLS alert) gets one fresh-connection retry, since
    the provider may already be working on it. The two kinds are counted apart,
    so connect failures never use up that one retry. Every attempt uses a new
    client: a bad socket or TLS session is exactly what is being retried.
    """
    attempts = 0
    retries = {True: 0, False: 0}  # keyed by never_sent
    try:
        while True:
            client, req = fresh_request()
            try:
                return client, await _send_unless_abandoned(client, req, request, request_id)
            except _RelayCancelled:
                await client.aclose()
                raise
            except Exception as exc:
                await client.aclose()
                attempts += 1
                never_sent = isinstance(exc, (httpx.ConnectTimeout, httpx.ConnectError))
                limit = RELAY_CONNECT_RETRIES if never_sent else min(1, RELAY_CONNECT_RETRIES)
                detail = "" if never_sent else "\n" + traceback.format_exc()
                print(
                    f"[{provider} relay] {model!r} connection attempt {attempts} failed "
                    f"({retries[never_sent]}/{limit} retries of this kind used): "
                    f"{type(exc).__name__}: {exc}{detail}",
                    file=sys.stderr,
                )
                if retries[never_sent] >= limit:
                    exc.attempts = attempts
                    raise
                if request_id in _relay_cancelled or await request.is_disconnected():
                    raise _RelayCancelled() from exc
                retries[never_sent] += 1
                if request_id:
                    _relay_retries[request_id] = {
                        "attempt": retries[never_sent],
                        "max": limit,
                        "provider": provider,
                        "reason": type(exc).__name__,
                    }
                await asyncio.sleep(_RELAY_RETRY_DELAY_S)
    finally:
        _relay_retries.pop(request_id, None)


def _connect_failure_message(provider: str, exc: Exception) -> str:
    """httpx timeouts carry an empty str(), which the web UI could only show as
    "Unknown server error" - so always name the failure."""
    attempts = getattr(exc, "attempts", 1)
    text = f"Could not connect to {provider}: {type(exc).__name__} after {attempts} attempt{'s' if attempts != 1 else ''}."
    detail = str(exc).strip()[:200]
    return f"{text} {detail}" if detail else text


def _image_reference(url: str) -> str:
    """Make one image part reachable by a text-only model's MCP tools.

    A data: URL is written to the uploads directory under a content hash (the
    same image in a long history is stored once, not once per request) and the
    note carries the path. The OCR/vision MCP servers run on this machine and
    accept a path, an http(s) URL or a data: URL, so any of the three works as
    the argument to ocr_image.
    """
    import base64
    import hashlib

    if url.startswith("data:"):
        head, _, payload = url.partition(",")

        if "base64" in head:
            try:
                raw = base64.b64decode(payload)
            except Exception:
                raw = b""

            if raw:
                mime = head[5:].split(";")[0].lower()
                ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}.get(mime, ".png")
                UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
                dest = UPLOAD_DIR / f"history-{hashlib.sha256(raw).hexdigest()[:16]}{ext}"

                if not dest.exists():
                    dest.write_bytes(raw)

                return str(dest)

    if url.startswith(("http://", "https://")):
        return url

    return ""


def _drop_image_parts(messages: list) -> tuple[list, int]:
    """Swap image parts for a text note pointing at the image, for text-only models.

    The note names where the image lives and which tool reads it, so the model
    can still get at the content (ocr_image / vision tools) instead of losing it.
    Returns (messages, replaced count).
    """
    replaced = 0
    out = []

    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None

        if not isinstance(content, list):
            out.append(message)
            continue

        parts = []

        for part in content:
            if isinstance(part, dict) and part.get("type") in ("image_url", "input_image"):
                replaced += 1
                image = part.get("image_url")
                url = image.get("url") if isinstance(image, dict) else image
                ref = _image_reference(url) if isinstance(url, str) else ""

                if ref:
                    note = (
                        f"[image omitted: this model is text-only. The image is at {ref} - "
                        "read it with the ocr_image tool (text) or a vision tool (description).]"
                    )
                else:
                    note = "[image omitted: this model is text-only.]"

                parts.append({"type": "text", "text": note})
            else:
                parts.append(part)

        out.append({**message, "content": parts})

    return out, replaced


def _flatten_tool_content(messages: list) -> list:
    """Coerce a tool message's content to a plain string.

    OpenAI-shaped providers accept a parts array on a *user* message but require a
    string on a `tool` one: OpenCode rejects the whole request with
    ``messages.725.tool.content.str ... Input should be a valid string`` and nothing
    streams (found 2026-12-06 in a long chat where read_media left an image part in
    a tool result). Text parts are joined; anything else becomes the same kind of
    note the image sanitizer writes, so the model still learns the image exists and
    where it lives.
    """
    out = []

    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None

        if not isinstance(message, dict) or message.get("role") != "tool":
            out.append(message)
            continue

        if content is None or isinstance(content, str):
            out.append(message)
            continue

        if not isinstance(content, list):
            out.append({**message, "content": str(content)})
            continue

        texts = []

        for part in content:
            if not isinstance(part, dict):
                texts.append(str(part))
                continue

            if part.get("type") == "text":
                texts.append(str(part.get("text") or ""))
            elif part.get("type") in ("image_url", "input_image"):
                image = part.get("image_url")
                url = image.get("url") if isinstance(image, dict) else image
                ref = _image_reference(url) if isinstance(url, str) else ""
                texts.append(
                    f"[image omitted from the tool result: {ref}]" if ref
                    else "[image omitted from the tool result]"
                )

        out.append({**message, "content": "\n".join(text for text in texts if text)})

    return out


def _normalise_reasoning_field(chunk: object) -> None:
    """Rename delta.reasoning to delta.reasoning_content, in place.

    The web UI reads the model's thinking from delta.reasoning_content only
    (chat.service.ts). OpenCode's DeepSeek sends exactly that, so its thinking
    shows up in the thinking block. Evren (and OpenRouter) send the same text
    as delta.reasoning, which the UI silently ignores: for the whole thinking
    phase nothing is shown and the reply looks empty or stuck, then the answer
    or the tool call appears all at once. Only renamed when reasoning_content is
    absent, so a provider that sends both is left alone.
    """
    if not isinstance(chunk, dict):
        return

    for choice in chunk.get("choices") or []:
        delta = choice.get("delta") if isinstance(choice, dict) else None

        if isinstance(delta, dict) and "reasoning" in delta and "reasoning_content" not in delta:
            delta["reasoning_content"] = delta.pop("reasoning")


async def remote_chat_completions(request: Request) -> Response:
    """Entry point for remote models: streams for `stream: true`, and folds the
    same stream into one chat.completion for `stream: false` (the OpenAI
    default), which used to receive an SSE body it could not parse."""
    try:
        body = await request.json()
    except Exception:
        return _openai_error("expected JSON body", 400)

    if not isinstance(body, dict) or body.get("stream") is True:
        return await _remote_chat_stream(request)

    response = await _remote_chat_stream(request)

    if not isinstance(response, StreamingResponse) or response.status_code != 200:
        return response

    try:
        return JSONResponse(await relay_collect.collect_sse(response.body_iterator))
    except relay_collect.StreamError as exc:
        return _openai_error(str(exc)[:300], exc.status)
    finally:
        # the streaming response would have run this after sending; closing the
        # upstream connection must not depend on a client that never reads it
        if response.background is not None:
            await response.background()


async def _remote_chat_stream(request: Request) -> Response:
    """The HTTP target every pinned remote "model" (any provider) in the
    router actually points at (see server-models.cpp's remote-source patch -
    those entries are registered with this process's port, no spawned child
    at all). Must live at exactly this path: the router proxies the incoming
    request path verbatim, and the web UI always calls /v1/chat/completions
    with stream:true, so this both matches that path and speaks real SSE -
    a single buffered JSON reply is never reached by that code path."""
    try:
        body = await request.json()
    except Exception:
        return _openai_error("expected JSON body", 400)

    model = str(body.get("model", "")).strip()
    messages = body.get("messages")
    if not model or not isinstance(messages, list) or not messages:
        return _openai_error("expected {model, messages}", 400)

    resolved = _resolve_registered_model(model)
    if resolved is None:
        return _openai_error(f"model {model!r} is not pinned", 404)
    provider, real_model = resolved
    provider_cfg = PROVIDERS[provider]

    # A catalog provider that is not OpenAI-shaped (Claude only) cannot be relayed. Its pins are kept, but the call is refused.
    other_cfg = providers_other.OTHER_PROVIDERS.get(provider)
    if other_cfg is not None and not other_cfg.get("relay_ready"):
        return _openai_error(
            other_cfg.get("relay_note") or f"{provider} cannot be relayed from this panel", 400
        )

    key_path = provider_cfg["key_file"]
    if not key_path.exists() or key_path.stat().st_size == 0:
        return _openai_error(provider_cfg["no_key_message"], 400)
    key = key_path.read_text(encoding="utf-8").strip()

    upstream_messages = _flatten_tool_content(_sanitize_messages(messages))

    if provider in _NO_REASONING_FIELD:
        upstream_messages = [
            {k: v for k, v in m.items() if k != "reasoning_content"} if isinstance(m, dict) else m
            for m in upstream_messages
        ]

    if provider == "evren" and await _evren_text_only(real_model):
        upstream_messages, dropped_images = _drop_image_parts(upstream_messages)

        if dropped_images:
            print(f"[evren relay] {real_model!r} is text-only: replaced {dropped_images} image part(s) with a path note", file=sys.stderr)

    upstream_body: dict = {"model": real_model, "messages": upstream_messages, "stream": True}
    for field in _PASSTHROUGH_FIELDS:
        if field in body:
            upstream_body[field] = body[field]

    # Ask OpenRouter for the usage block on the last chunk (see _record_openrouter_spend). Sent only to the provider that documents it.
    if provider == "openrouter":
        upstream_body["usage"] = {"include": True}

    tools_in = body.get("tools")
    tool_names = [t.get("function", {}).get("name") for t in tools_in] if isinstance(tools_in, list) else None
    print(f"[{provider} relay] -> {real_model!r}: {len(messages)} messages, tools={tool_names}", file=sys.stderr)

    def _fresh_request(
        payload: dict | None = None, *, fresh: bool = False
    ) -> tuple[httpx.AsyncClient, httpx.Request]:
        # First attempt: shared pool, so the next agent turn reuses the open connection (~0.5 s saved to Z.ai). A retry gets its own client.
        client = (
            httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=RELAY_CONNECT_TIMEOUT_S))
            if fresh
            else _shared_relay_client()
        )
        req = client.build_request(
            "POST",
            provider_cfg["chat_url"],
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                **_extra_headers(provider, messages),
            },
            json=upstream_body if payload is None else payload,
        )
        return client, req

    # Errors before any response exists (DNS, connect, stray TLS alerts) are one connection attempt: _relay_connect logs and retries.
    # After the last attempt the UI gets a real _openai_error, not a bare disconnect.
    request_id = _relay_request_id(body.get("panel_request_id"))

    async def _connect(payload: dict | None = None):
        calls = 0

        def make():
            nonlocal calls
            calls += 1
            return _fresh_request(payload, fresh=calls > 1)

        return await _relay_connect(make, request, request_id, provider, real_model)

    try:
        client, upstream = await _connect()
    except _RelayCancelled:
        return _openai_error("Request cancelled.", 499)
    except Exception as exc:
        return _openai_error(_connect_failure_message(provider, exc), 502)

    if upstream.status_code == 200 and provider in _USAGE_RECORDERS:
        _USAGE_RECORDERS[provider](model)

    # A rejection before the first stream byte is a pre-flight decision. Some describe the request (a pinned knob, a history strict models audit) and are repairable.
    # They go through this one bounded loop. Anything the upstream message does not name goes to the UI untouched.
    if upstream.status_code != 200:
        repair_attempts = 0
        repairs_accumulate = upstream_body  # repairs build on each other
        # Set before the repair loop: error_body used to be set only inside it (400s only), so the log line below raised UnboundLocalError for 429, 502/503, 401/403.
        # One read per rejection: here for the first, plus the guarded re-read at the end of each retry.
        error_body = await upstream.aread()
        while upstream.status_code == 400 and repair_attempts < 3:
            await upstream.aclose()
            await client.aclose()
            repair_attempts += 1

            repaired_body: dict | None = None
            note = ""
            if (
                provider == "opencode"
                and b"temperature" in error_body
                and "temperature" in repairs_accumulate
            ):
                # Some OpenCode Go models pin temperature to 1 ("only 1 is allowed"; kimi-k2.7-code). The UI always sends its setting.
                # Retry without the field. Check the body that will be sent, not the original: after an earlier repair removed it, the old check re-triggered and wasted the last attempt.
                repaired_body = {k: v for k, v in repairs_accumulate.items() if k != "temperature"}
                note = "temperature"

            if repaired_body is None and provider == "opencode" and (
                b"role 'assistant' must not be empty" in error_body
                or b"must be followed by tool messages" in error_body
            ):
                # Console Go audits the replayed history: a conversation with a cut-off generation or stray tool call stays broken for strict models. Repair the shape once and resend.
                # Headers stay the same (the OpenCode session id comes from the original messages, which keeps the cache). Sanitize the outgoing history, not the original.
                candidate = repairs_accumulate.get("messages", messages)
                sanitized = _sanitize_history(candidate)
                if sanitized != candidate:
                    repaired_body = {**repairs_accumulate, "messages": sanitized}
                    note = f"history ({len(candidate)} -> {len(sanitized)} messages)"
                else:
                    print(
                        f"[{provider} relay] {real_model!r} rejected the history shape "
                        f"but nothing repairable was found in the outgoing body",
                        file=sys.stderr,
                    )

            if repaired_body is None:
                break
            repairs_accumulate = repaired_body  # next repair builds on this
            print(
                f"[{provider} relay] {real_model!r} rejected {note}; retrying ({repair_attempts})",
                file=sys.stderr,
            )
            try:
                client, upstream = await _connect(repaired_body)
            except Exception as exc:
                print(
                    f"[{provider} relay] repair retry failed to connect: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                )
                break
            if upstream.status_code == 200 and provider in _USAGE_RECORDERS:
                # The recording block above saw the first status (the 400); count a repaired success here.
                _USAGE_RECORDERS[provider](model)
            if upstream.status_code != 200:
                # This attempt's own body, for the next decision and the final log. Guarded: a 200 is the SSE stream, and reading it would swallow the answer.
                error_body = await upstream.aread()

        # Evren answers 503 model_capacity_exhausted when its fleet is full (Retry-After ~15 s) and the same model answers 200 later.
        # Wait it out instead of showing an error dialog. Bounded: 3 retries.
        evren_waits = 0
        while (
            provider == "evren"
            and upstream.status_code == 503
            and b"model_capacity_exhausted" in error_body
            and evren_waits < 3
        ):
            evren_waits += 1
            try:
                wait = float(upstream.headers.get("retry-after") or 15)
            except ValueError:
                wait = 15.0
            wait = max(5.0, min(wait, 20.0))
            await upstream.aclose()
            await client.aclose()
            print(
                f"[evren relay] {real_model!r} is at capacity; retrying in {wait:.0f}s ({evren_waits}/3)",
                file=sys.stderr,
            )
            await asyncio.sleep(wait)
            try:
                client, upstream = await _connect()
            except Exception as exc:
                print(f"[evren relay] capacity retry failed to connect: {type(exc).__name__}: {exc}", file=sys.stderr)
                break
            if upstream.status_code != 200:
                error_body = await upstream.aread()

        if upstream.status_code != 200:
            await client.aclose()
            # Pre-stream rejections had no logging: the request never reached the streaming loop, so no other log line fired.
            print(f"[{provider} relay] {real_model!r} rejected before streaming: HTTP {upstream.status_code}: {error_body[:500]!r}", file=sys.stderr)
            error_body = _enrich_error_message(error_body)
            # A context overflow is not repairable by resending. Say what to do in the same sentence as what went wrong.
            # Numbers come from the upstream message, so the text does not go stale (OpenCode Go: "exceeded model token limit: 262144 (requested: 315279)").
            limits = _parse_token_limit_error(error_body)
            if limits:
                limit, _requested = limits
                # Teach the gauge: upstream only reveals its real window on a
                # rejection, so this is the cheapest moment it's ever known.
                try:
                    _record_context_limit(model, limit)
                except Exception:
                    pass  # recording must never change the relayed status
                try:
                    parsed = json.loads(error_body)
                    msg = str(parsed["error"].get("message", ""))
                    parsed["error"]["message"] = (
                        f"{msg}\n\n"
                        "This conversation is longer than this model's context window. "
                        "No request setting can fix that - start a new chat (or compact "
                        "this one in the UI), or pick a model with a larger context. "
                        "Tools off is NOT what saves you here: the history itself is too big."
                    )
                    error_body = json.dumps(parsed).encode()
                except Exception:
                    pass  # never turn a parse hiccup into a 500 of our own
            return Response(content=error_body, status_code=upstream.status_code, media_type="application/json")

    async def relay():
        # Rewrite each chunk's "model" from the provider id back to the router-registered one. The UI saves this field and reads it back to keep the same model; a raw provider id would fail with "model not found".
        # Do not synthesize "data: [DONE]" when OpenRouter sent none, even on an exception. The UI parser ignores "error", so a fake [DONE] would show a cut-off reply as complete.
        # Without [DONE] the UI runs its own lost-connection path. See resolve_child_for_conv (SERVER_MODEL_SOURCE_REMOTE) for why that resume fails fast.
        saw_done = False

        # Keepalive gate: the upstream is read by its own task, so this loop can time out on silence without cancelling a running httpx read (see _relay_ping_interval).
        ping_interval = _relay_ping_interval(body)
        line_queue: asyncio.Queue = asyncio.Queue()
        relay_eof = object()

        async def pump_upstream_lines() -> None:
            try:
                async for line in upstream.aiter_lines():
                    await line_queue.put(line)
            except BaseException as exc:  # re-raised in the consuming loop
                line_queue.put_nowait(exc)
            finally:
                line_queue.put_nowait(relay_eof)

        pump = asyncio.create_task(pump_upstream_lines())

        # Text deltas are held a few tens of ms and sent as one event (see relay_stream.py). Any other event drains the held text first, so order is kept.
        coalescer = relay_stream.DeltaCoalescer()

        try:
            while True:
                # Queued lines first: behind a slow client the backlog merges into a few large events.
                try:
                    line = line_queue.get_nowait()
                except asyncio.QueueEmpty:
                    # Wait only as long as held-back text may be held; with
                    # nothing held, the keepalive interval as before.
                    wait = ping_interval if coalescer.empty else max(0.001, coalescer.time_left())
                    try:
                        line = await asyncio.wait_for(line_queue.get(), timeout=wait)
                    except asyncio.TimeoutError:
                        held = coalescer.drain()
                        if held:
                            for out in held:
                                yield out
                        else:
                            # Same keepalive as llama-server: an empty SSE comment that parsers skip.
                            yield b":\n\n"
                        continue

                if line is relay_eof:
                    for out in coalescer.drain():
                        yield out
                    break

                if isinstance(line, BaseException):
                    for out in coalescer.drain():
                        yield out
                    raise line

                if not line:
                    continue
                if not line.startswith("data: "):
                    for out in coalescer.drain():
                        yield out
                    yield (line + "\n\n").encode()
                    continue
                payload = line[len("data: "):]
                if payload.strip() == "[DONE]":
                    saw_done = True
                    for out in coalescer.drain():
                        yield out
                    yield b"data: [DONE]\n\n"
                    continue
                try:
                    chunk = json.loads(payload)
                    if isinstance(chunk, dict) and isinstance(chunk.get("error"), dict):
                        # A provider failure (rate limit, overload) arrives as a chunk with "choices": [] and an "error" object, not an HTTP status, so the pre-flight check misses it.
                        # It is often followed by a clean [DONE], so the no-[DONE] trick below does not fire either. The UI parser ignores "error".
                        # Turn it into message content so it is visible.
                        err_msg = chunk["error"].get("message", "unknown upstream error")
                        print(f"[{provider} relay] {real_model!r} reported an in-stream error: {chunk['error']}", file=sys.stderr)
                        visible = {
                            "id": chunk.get("id", ""),
                            "object": "chat.completion.chunk",
                            "model": model,
                            "choices": [{
                                "index": 0,
                                "delta": {"role": "assistant", "content": f"\n\n**Upstream error:** {err_msg}\n"},
                                "finish_reason": None
                            }],
                        }
                        for out in coalescer.drain():
                            yield out
                        yield f"data: {json.dumps(visible)}\n\n".encode()
                        continue
                    if isinstance(chunk, dict) and "model" in chunk:
                        chunk["model"] = model
                    _normalise_reasoning_field(chunk)
                    # OpenRouter reports real usage on a final chunk (usage.cost, prompt_tokens, completion_tokens) before [DONE], when asked with usage.include.
                    # It is the only per-message spend source (/credits is account-wide), so it feeds the gauge.
                    # Wrapped defensively: a shape change must not break the answer stream.
                    if provider == "openrouter" and isinstance(chunk, dict):
                        usage = chunk.get("usage")
                        if isinstance(usage, dict) and usage:
                            _record_openrouter_spend(model, usage)
                    for out in coalescer.feed(chunk):
                        yield out
                except Exception:
                    for out in coalescer.drain():
                        yield out
                    yield (line + "\n\n").encode()
        except Exception as exc:
            # text held back for coalescing must not die with the stream
            for out in coalescer.drain():
                yield out
            # uvicorn's log_level="warning" would hide this; print() still reaches the journal (journalctl --user -u mcp-panel-backend).
            print(f"[{provider} relay] stream to {model!r} ended abnormally: {type(exc).__name__}: {exc}", file=sys.stderr)
            saw_done = True  # already logged above; the plain "no [DONE]" log below is for the other, silent case
        finally:
            # the timestamped pump is done or being abandoned; closing the
            # upstream below unblocks it either way
            pump.cancel()
            await upstream.aclose()
            await client.aclose()

        if not saw_done:
            # Upstream closed cleanly without [DONE] or a finish_reason. httpx treats that as a normal end, so the except block does not run.
            print(f"[{provider} relay] stream to {model!r} ended with no [DONE]/finish_reason (upstream closed early)", file=sys.stderr)

    stream = relay()
    stream_headers: dict[str, str] = {}
    # Gzip only for a client that asked for it. llama-server's router proxy strips Accept-Encoding (server-models.cpp); a browser on this port directly is the case this serves. RELAY_GZIP=0 turns it off.
    if relay_stream.client_accepts_gzip(request.headers.get("accept-encoding")):
        stream = relay_stream.gzip_stream(stream)
        stream_headers = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"}
    return StreamingResponse(stream, media_type="text/event-stream", headers=stream_headers)


async def router_props(request: Request) -> JSONResponse:
    """The web UI probes GET /props?model=<id> for every model it thinks is
    loaded (capabilities/modalities), proxied straight through by the router
    exactly like /v1/chat/completions. A minimal real response here, not the
    framework's bare 404: a 404 from this path was observed to crash the
    router process (something in its proxy/streaming layer for a small,
    connection-closing error response - never fully root-caused, but a real
    200 with a body sidesteps it entirely, and implementing this properly is
    the right fix regardless since a real llama-server child always answers
    its own /props).

    n_ctx here is NOT hardcoded to 0: for a local llama-server model this
    handler never runs (the child answers its own /props), but for pinned
    remote models it is the only /props in the picture, and it is what feeds
    the web UI's context gauge via getModelContextSize(). A remote provider
    publishes its window only through "exceeded model token limit" errors,
    so if one has ever been seen for this id, replay it here (see
    CONTEXT_LIMITS_FILE) - otherwise the gauge stays empty and the user
    only learns the window exists by overflowing it at request time."""
    registered = str(request.query_params.get("model", ""))
    # n_ctx is the limit this provider enforced, else the catalog's (see _context_window). Unknown is null, not 0: the gauge read 0 as a zero-token window.
    try:
        resolved = _resolve_registered_model(registered)
    except Exception:
        resolved = None
    # every provider tries the OpenRouter catalog, so a model it does not list
    # stays unknown rather than inheriting a different variant's number
    n_ctx = await _context_window(registered, resolved[1]) if resolved else _context_limit_for(registered)
    return JSONResponse({
        "default_generation_settings": {"params": {}, "n_ctx": n_ctx},
        "model_path": "",
        "model_alias": registered,
        "build_info": "",
    })

