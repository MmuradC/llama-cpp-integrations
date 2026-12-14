# Troubleshooting

**`does not match the pinned llama.cpp base` / `is missing; this does not look
like the pinned checkout`** - the checkout is not at `v1.1.1`. Use a clean
checkout of that release. If you intentionally modified those files, `--force`
backs them up and replaces them.

**`--setup-backend` fails with "ensurepip is not available"** - Debian and
Ubuntu keep venv support in a separate package. Install it
(`sudo apt install python3-venv`, or `python3.13-venv` for a specific
interpreter), remove `panel/backend/.venv`, and re-run
`install.py <tree> --setup-backend`.

**The panel is empty or the UI does not load** - confirm `ui/apps/chat/dist/index.html`
exists (reinstall without `--no-ui-dist`, or `--build-ui`): CMake embeds that
bundle before anything else. Rebuild `llama-server` after installing.

**Panel shows "backend unreachable"** - the backend must run on port 9010. Check
`curl http://127.0.0.1:9010/api/health`. The response's `capabilities` block
names each unavailable feature and why.

**Remote models answer `Server error (500)` / `proxy error: Could not establish
connection`** - `llama-server` relays them to the panel on `127.0.0.1:9010`.
Check `curl http://127.0.0.1:9010/api/health` on the server. A panel bound to a
Tailscale or LAN address listens on loopback too; if the log says `not listening
on 127.0.0.1:9010`, another process holds that port.

**RAG routes return 503** - `rag_core.py` was not found. Set `RAG_CORE_PATH` to
a directory holding it, and make sure numpy is installed in the venv.
The rest of the panel works without RAG.

**Pinned models do not mirror to a second host** - `SERVE_HOST` is empty by
default. Set it (and `SERVE_LLAMA_URL` if you want the router reload) to
restore the two-host mirror; ssh must be able to reach that host without a
password.

**sd-server power switch missing** - `SD_UNIT` is empty or you are not on
Linux. Set it to the user unit name, e.g. `sd-server.service`.

**Provider usage counters are zero after moving the install** - state lives in
`secrets_dir`. Point `MCP_SECRETS_DIR` at the old directory to keep history.

## Known limits

- The package is pinned to `v1.1.1`. A newer checkout is refused by hash;
  rebuilding the package for a new commit is a maintainer task, not something
  the installer can do.
- The prebuilt UI bundle fixes the panel port at 9010. Other ports require
  `--build-ui`.
- macOS and Windows are supported by design and exercised by the CI template,
  but the release was validated end-to-end on Linux only.
- Pinned models for the nine extra providers are recorded and shown, but only
  four providers are routable through the C++ hooks; the panel says so on each
  row.
- RAG needs `rag_core.py`, numpy and an embedding-capable llama-server. The
  package ships none of the MCP tree and degrades with a clear 503.
- Features of the reference fork that this panel does not use (fontspec,
  markdown/code-block tweaks, PWA/attachments, agentic write tools) are
  deliberately **not** packaged.

**`unknown pre-tokenizer type: 'qwen4'`** - llama.cpp is older than v1.1.1, which added Qwen4. Check out `v1.1.1` and rebuild llama-server.
