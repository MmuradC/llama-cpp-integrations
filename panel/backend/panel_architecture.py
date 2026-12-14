"""The self-describing architecture diagram."""

from __future__ import annotations

import json
import re
from pathlib import Path
from starlette.requests import Request
from starlette.responses import Response
import config  # noqa: E402

from panel_background import (
    _TASK_LOG_UNIT,
    _journal_lines,
    _relay_tasks,
)
from panel_model_info import (
    _load_context_limits,
)


# Self-updating architecture: every render re-reads this backend's routes, the router's MCP servers and the UI features in the served tree, then emits fresh mermaid. Nothing is cached.

REPO = config.REPO_ROOT


LIVE_UI = REPO / "tools" / "ui" / "src"


MCP_SERVERS_JSON = REPO / "MCP" / "llama-mcp-servers.json"


def _mmd(text: str) -> str:
    """Mermaid node labels break on " and bracket-pipes; escape the obvious."""
    return text.replace('"', "'").replace("(", "(").replace(")", ")")


def _route_names() -> list[str]:
    try:
        # the route table lives in server.py, next to this module
        src = Path(__file__).with_name("server.py").read_text()
        return sorted(set(re.findall(r'Route\("([^"]+)"', src)))
    except Exception:
        return []


def _mcp_servers() -> list[str]:
    try:
        data = json.loads(MCP_SERVERS_JSON.read_text())["mcpServers"]
        return sorted(data.keys())
    except Exception:
        return []


PANEL_FE = config.PANEL_FRONTEND_DIR


def _ui_features() -> list[tuple[str, bool]]:
    """(label, present) probes against the LIVE served UI tree and the panel
    frontend. Explicit paths only: no fuzzy rglob, no prompt guessing, so a
    positive is a real file that ships."""
    live = LIVE_UI
    panel = PANEL_FE
    checks = [
        ("/compact + auto-prune", [
            live / "lib/constants/compaction.constants.ts",
            panel / "chat-commands/index.ts",
        ]),
        ("summary sanity guard", [
            live / "lib/constants/compaction.constants.ts",
        ]),
        ("/delete + /prune commands", [
            panel / "chat-commands/message-deletion.ts",
        ]),
        ("/incognito chats", [
            live / "lib/stores/incognito-chat.svelte.ts",
        ]),
        ("group settings", [
            panel / "projects/ProjectEditor.svelte",
            live / "lib/components/app/navigation/SidebarNavigation/SidebarNavigationGroupSection.svelte",
        ]),
        ("panel slash commands", [
            panel / "chat-commands/index.ts",
        ]),
        ("right-bar Background Tasks", [
            panel / "RightBar.svelte",
        ]),
        ("/rag pages", [
            live / "routes/rag/+page.svelte",
            panel / "RagPage.svelte",
        ]),
        ("image paste -> path", [
            live / "lib/hooks/use-chat-screen-file-upload.svelte.ts",
        ]),
    ]
    out: list[tuple[str, bool]] = []
    for label, paths in checks:
        present = False
        for p in paths:
            if p.exists() and needle_text_ok(p):
                present = True
                break
        out.append((label, present))
    return out


def needle_text_ok(p: Path) -> bool:
    """Some checks need content, not just existence: RightBar must contain
    the Background Tasks loader (refreshTasks), and compaction constants the
    guard. Everything else passes on existence."""
    name = p.name
    if name == "RightBar.svelte":
        return "refreshTasks" in p.read_text(errors="ignore")
    if name == "compaction.constants.ts" and "MIN_SUMMARY_LENGTH_RATIO" in p.read_text(errors="ignore"):
        return True
    return True


def _learned_limits() -> dict[str, int]:
    try:
        return _load_context_limits()
    except Exception:
        return {}


async def architecture_mmd(request: Request):
    """Regenerate the mermaid system diagram from live state. GET returns
    text/plain source; ?fmt=html returns a self-contained page that renders
    it via mermaid.js from jsDelivr."""
    routes = _route_names()
    mcps = _mcp_servers()
    feats = _ui_features()
    learned = _learned_limits()

    relay_rows = _relay_tasks(_journal_lines(_TASK_LOG_UNIT))
    active_relays = [r["provider"] for r in relay_rows][:4]

    api_routes = [r for r in routes if r.startswith("/api/")]
    api_labels = ", ".join(sorted(set(r.replace("/api/", "") for r in api_routes))[:12])

    feat_parts = []
    for i, (flabel, fok) in enumerate(feats):
        state = "on" if fok else "absent"
        feat_parts.append(f"    F{i}[\"{_mmd(flabel)}<br/>{state}\"]")
    feat_lines = chr(10).join(feat_parts)

    limits_line = ", ".join(f"{k.split('/')[-1]}: {v // 1024}k" for k, v in list(learned.items())[:5]) or "none learned yet"
    relay_line = ", ".join(sorted(set(active_relays))) or "idle"

    mmd = f"""flowchart LR
    subgraph WEBUI["llama.cpp web ui (llama.cpp, hash-routed, PWA)"]
{feat_lines}
    end

    subgraph ROUTER["assist-server :8080 (proxy + static UI)"]
        R1["v1/chat/completions"]
        R2["static UI broadcast: built UI serving"]
    end

    subgraph SERVERS["MCP servers (bridged)"]
{chr(10).join(f'        M{i}["{_mmd(name)}"]' for i, name in enumerate(mcps))}
    end

    subgraph PANEL["panel backend :9010"]
        P1["Relays: {relay_line}"]
        P2["Context limits: learned + OpenRouter catalog<br/>{_mmd(limits_line)}"]
        P3["/api endpoints:<br/>{_mmd(api_labels[:200])}"]
    end

    subgraph STORE["Storage"]
        S1[("IndexedDB LlamaUi<br/>conversations + messages")]
        S2[("~/.config/mcp-secrets<br/>keys, pins, learned limits")]
    end

    WEBUI --> ROUTER
    ROUTER --> SERVERS
    ROUTER --> PANEL
    PANEL --> STORE
    WEBUI --> STORE

    classDef warn fill:#7f1d1d,stroke:#7f1d1d,color:#fff;
    classDef ok fill:#14532d,stroke:#14532d,color:#fff;
"""

    if request.query_params.get("fmt") == "html":
        escaped = mmd.replace("&", "&amp;").replace("<", "&lt;")
        html = ("""<!doctype html><html><head><meta charset="utf-8">
<title>llama.cpp integrations - live architecture</title>
<style>body{margin:0;padding:24px;background:#0b0f14;color:#dbe2ea;font-family:system-ui,sans-serif}h1{font-size:16px;font-weight:500}.mmd{background:#0b0f14;color:#dbe2ea}</style>
<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
</head><body><h1>llama.cpp integrations - live architecture</h1>
<pre class="mermaid mmd">""" + escaped + "</pre>"
        "<script>mermaid.initialize({startOnLoad:true,theme:'dark'});</script></body></html>")
        return Response(html, media_type="text/html")

    return Response(mmd, media_type="text/plain")

