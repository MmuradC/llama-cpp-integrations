"""Dashboard data for the llama.cpp right-bar panel.

Aggregates, on every request:
  - each of the 9 MCP servers: a real handshake through the bridge (SSE) to
    get a live tool count and round-trip time, not just "configured"
  - GPU: total/used/free VRAM and utilisation, per device
  - llama-server: which model(s) are currently loaded
  - sd-server: reachable or not, and which diffusion model is loaded

This is intentionally separate from llama.cpp's own source tree: the Svelte
panel in ../frontend imports nothing from here except this HTTP endpoint's
JSON, so the panel's data logic can change without touching the llama.cpp
fork at all.

Config:
    PANEL_PORT           default 9010
    MCP_BRIDGE_URL        default http://127.0.0.1:9000
    LLAMA_SERVER_URL      default http://127.0.0.1:8080
    SD_SERVER_URL         default http://127.0.0.1:1234
    ALLOW_ORIGIN          default http://127.0.0.1:8080

Layout: this file holds only the route table, the middleware and the entry
point. The handlers and their helpers live in sibling modules, one concern
each (a module imports only from the ones listed before it, never from this
file):

    panel_core        shared constants, provider and secret tables, pin files
    panel_dashboard   MCP/GPU/llama-server status, sd-server control
    panel_catalogs    remote model catalogs, registered-model lookups
    panel_usage       usage counters, rollups, usage pages
    panel_store       conversation sync and the shared multi-device store
    panel_settings    API keys, permission mode, UI config, health, restart
    panel_remote      commands and files on other machines over SSH
    panel_files       pending file writes a human approves
    panel_pins        pinned models per provider
    panel_uploads     pasted-image uploads
    panel_model_info  context limits and per-model info
    panel_relay       the remote-model relay (/v1/chat/completions)
    panel_background  background tasks from the journal
    panel_architecture  the architecture diagram
    panel_rag_routes  RAG collection routes

A test that replaces a module-level name must patch the module that uses it
(`from X import name` copies the binding).
"""

from __future__ import annotations

import socket
import sys
import uvicorn
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.routing import Route
import config  # noqa: E402
import local_hf  # noqa: E402
import providers_other  # noqa: E402
import memory_store  # noqa: E402
import projects_store  # noqa: E402
import skills_store  # noqa: E402
import auth_guard

from panel_architecture import (
    architecture_mmd,
)
from panel_background import (
    background_tasks,
    context_limits,
)
from panel_catalogs import (
    evren_models,
    evren_quota,
    nim_models,
    opencode_models,
    openrouter_models,
    zai_models,
)
from panel_core import (
    ALLOW_ORIGINS,
    LLAMA_URL,
    PORT,
)
from panel_dashboard import (
    dashboard,
    sd_server_control,
    sd_server_status,
)
from panel_files import (
    files_pending,
    files_write_action,
)
from panel_model_info import (
    model_info,
)
from panel_pins import (
    pinned_add,
    pinned_list,
    pinned_remove,
)
from panel_rag_routes import (
    rag_create,
    rag_delete,
    rag_delete_document,
    rag_get,
    rag_list,
    rag_upload,
)
from panel_relay import (
    relay_retry_cancel,
    relay_retry_status,
    remote_chat_completions,
    router_props,
)
from panel_remote import (
    remote_active,
    remote_device_delete,
    remote_device_save,
    remote_devices_list,
    remote_exec,
    remote_list,
    remote_read,
    remote_write,
)
from panel_settings import (
    catch_all,
    health,
    panel_restart,
    permission_mode_active_get,
    permission_mode_active_save,
    permission_mode_get,
    permission_mode_save,
    secrets_save,
    secrets_status,
    ui_config,
)
from panel_store import (
    _store_db,
    conversation_sync_repair,
    conversation_sync_status,
    store_chat_device_get,
    store_chat_device_set,
    store_client_log,
    store_device_forget,
    store_device_register,
    store_devices,
    store_events,
    store_lock,
    store_mutations,
    store_snapshot,
    store_unlock,
)
from panel_uploads import (
    upload_image,
)
from panel_usage import (
    nim_usage,
    nim_usage_page,
    opencode_plan_usage,
    opencode_usage,
    opencode_usage_page,
    openrouter_usage_page,
    provider_usage,
    usage_history,
    usage_summary,
)


# Requests that do not come from this machine need this token (auth_guard).
PANEL_TOKEN = auth_guard.load_token(config.PANEL_TOKEN, config.PANEL_TOKEN_FILE)


app = Starlette(
    routes=[
        Route("/api/health", health),
        Route("/api/dashboard", dashboard),
        Route("/api/sd-server", sd_server_status, methods=["GET"]),
        Route("/api/sd-server/control", sd_server_control, methods=["POST"]),
        Route("/api/openrouter/models", openrouter_models),
        Route("/api/nim/models", nim_models),
        Route("/api/evren/models", evren_models),
        Route("/api/evren/quota", evren_quota),
        Route("/api/zai/models", zai_models),
        Route("/api/nim/usage", nim_usage),
        Route("/api/provider-usage", provider_usage),
        Route("/api/usage-summary", usage_summary),
        Route("/api/usage-history", usage_history),
        Route("/api/background-tasks", background_tasks),
        Route("/api/context-limits", context_limits),
        Route("/api/model-info", model_info),
        Route("/api/architecture.mmd", architecture_mmd),
        Route("/api/opencode/models", opencode_models),
        # Above the generic provider routes, or /api/local/models is answered as provider "local".
        *local_hf.build_routes(LLAMA_URL),
        # The nine catalog providers. Keep them below the four literal /api/*/models routes:
        # Starlette matches in order, so /api/{provider}/models would swallow all four.
        *providers_other.build_routes(),
        # Persistent notes the model keeps across chats (see memory_store.py)
        *memory_store.build_routes(),
        # Projects shared between devices (see projects_store.py)
        *projects_store.build_routes(),
        # Reusable task procedures, read from SKILL.md directories (see skills_store.py)
        *skills_store.build_routes(),
        Route("/api/opencode/usage", opencode_usage),
        Route("/api/opencode/plan-usage", opencode_plan_usage),
        Route("/nim-usage", nim_usage_page),
        Route("/opencode-usage", opencode_usage_page),
        Route("/openrouter-usage", openrouter_usage_page),
        Route("/api/{provider}/pinned", pinned_list),
        Route("/api/{provider}/pin", pinned_add, methods=["POST"]),
        Route("/api/{provider}/unpin", pinned_remove, methods=["POST"]),
        Route("/v1/chat/completions", remote_chat_completions, methods=["POST"]),
        Route("/api/relay/status", relay_retry_status, methods=["GET"]),
        Route("/api/relay/cancel", relay_retry_cancel, methods=["POST"]),
        Route("/props", router_props),
        Route("/api/secrets", secrets_status),
        Route("/api/secrets/{name}", secrets_save, methods=["POST"]),
        Route("/api/permission-mode", permission_mode_get, methods=["GET"]),
        Route("/api/permission-mode", permission_mode_save, methods=["POST"]),
        Route("/api/permission-mode/active", permission_mode_active_get, methods=["GET"]),
        Route("/api/permission-mode/active", permission_mode_active_save, methods=["POST"]),
        Route("/api/sync/status", conversation_sync_status, methods=["GET"]),
        Route("/api/sync/repair", conversation_sync_repair, methods=["POST"]),
        Route("/api/store/device", store_device_register, methods=["POST"]),
        Route("/api/store/chat-device", store_chat_device_get, methods=["GET"]),
        Route("/api/store/chat-device", store_chat_device_set, methods=["POST"]),
        Route("/api/ui-config", ui_config, methods=["GET"]),
        Route("/api/remote/devices", remote_devices_list, methods=["GET"]),
        Route("/api/remote/devices", remote_device_save, methods=["POST"]),
        Route("/api/remote/devices/{name}", remote_device_delete, methods=["DELETE"]),
        Route("/api/store/devices/{id}", store_device_forget, methods=["DELETE"]),
        Route("/api/remote/active", remote_active, methods=["GET"]),
        Route("/api/remote/list", remote_list, methods=["GET"]),
        Route("/api/remote/read", remote_read, methods=["GET"]),
        Route("/api/remote/write", remote_write, methods=["POST"]),
        Route("/api/remote/exec", remote_exec, methods=["POST"]),
        Route("/api/store/devices", store_devices, methods=["GET"]),
        Route("/api/store/lock", store_lock, methods=["POST"]),
        Route("/api/store/unlock", store_unlock, methods=["POST"]),
        Route("/api/store/mutations", store_mutations, methods=["POST"]),
        Route("/api/store/snapshot", store_snapshot, methods=["GET"]),
        Route("/api/store/client-log", store_client_log, methods=["POST"]),
        Route("/api/panel/restart", panel_restart, methods=["POST"]),
        Route("/api/store/events", store_events, methods=["GET"]),
        Route("/api/upload-image", upload_image, methods=["POST"]),
        Route("/api/rag/collections", rag_list, methods=["GET"]),
        Route("/api/rag/collections", rag_create, methods=["POST"]),
        Route("/api/rag/collections/{id}", rag_get, methods=["GET"]),
        Route("/api/rag/collections/{id}", rag_delete, methods=["DELETE"]),
        Route("/api/rag/collections/{id}/documents", rag_upload, methods=["POST"]),
        Route("/api/rag/collections/{id}/documents/{doc_id}", rag_delete_document, methods=["DELETE"]),
        Route("/api/files/pending", files_pending, methods=["GET"]),
        Route("/api/files/{handle}/{action}", files_write_action, methods=["POST"]),
        # must stay last: matches anything not matched above, see catch_all()
        Route("/{path:path}", catch_all, methods=["GET", "POST"]),
    ],
    middleware=[
        Middleware(
            CORSMiddleware,
            allow_origins=ALLOW_ORIGINS,
            allow_methods=["GET", "POST", "DELETE"],
            allow_headers=["Authorization", "Content-Type"],
        ),
        Middleware(
            auth_guard.Guard,
            allow_origins=ALLOW_ORIGINS,
            allowed_hosts=config.PANEL_ALLOWED_HOSTS,
            trusted_key_hosts=config.PANEL_TRUSTED_KEY_HOSTS,
            token=PANEL_TOKEN,
        ),
    ],
)


def serve_panel(addresses: list[str], port: int) -> None:
    """Run the app on every address in `addresses` (see config.listen_addresses).

    The first address is required; an extra one that cannot be bound (the port
    is taken there) is reported and skipped rather than stopping the panel.
    """
    if len(addresses) == 1:
        uvicorn.run(app, host=addresses[0], port=port, log_level="warning")
        return
    sockets = []
    for index, address in enumerate(addresses):
        sock = socket.socket(socket.AF_INET6 if ":" in address else socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((address, port))
        except OSError as exc:
            sock.close()
            if index == 0:
                raise
            print(f"[panel] not listening on {address}:{port}: {exc}", file=sys.stderr)
            continue
        sock.set_inheritable(True)
        sockets.append(sock)
    uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=sockets)


if __name__ == "__main__":
    # Open the store (and import the old JSON layout, once) before the first request.
    try:
        _store_db()
    except Exception as exc:  # the first request retries
        print(f"[store] could not open the store at start: {exc}", file=sys.stderr)

    if any(a not in ("127.0.0.1", "::1", "localhost") for a in config.PANEL_LISTEN):
        where = "PANEL_TOKEN" if config.PANEL_TOKEN else config.PANEL_TOKEN_FILE
        print(f"[panel] listening beyond loopback: other machines need the token in {where}",
              file=sys.stderr)

    serve_panel(config.PANEL_LISTEN, PORT)

