# Configuration

The backend reads one optional JSON file and a set of environment variables.
Precedence is **environment variable > config file > default**. Every option
works on every platform; the defaults reproduce the original Linux deployment.

Config file: `$PANEL_CONFIG_DIR/config.json`, otherwise
`~/.config/llama-panel/config.json` on Linux (or `$XDG_CONFIG_HOME`),
`~/Library/Application Support/llama-panel/config.json` on macOS, and
`%APPDATA%\llama-panel\config.json` on Windows. See `config.example.json`.
Keys are the lower-case form of the environment variables (`panel_port`,
`serve_host`, ...).

Setting `PANEL_CONFIG_DIR` relocates config, secrets and state **together** -
useful for an isolated profile or a test install.

| Environment | Config key | Default | Meaning |
|---|---|---|---|
| `PANEL_HOST` | `panel_host` | `127.0.0.1` | Bind address. `HOST` is consulted when this is unset. A specific address also listens on `127.0.0.1` (see below). |
| `LLAMA_UI_PORT` | *(environment only)* | `8080` | llama-server port, used for the two defaults below. |
| `PANEL_TOKEN` | `panel_token` | *(a generated token in `mcp-secrets/panel-token`)* | Shared secret that every request not coming from this machine must send as `Authorization: Bearer <token>`. |
| `PANEL_TRUSTED_KEY_HOSTS` | `trusted_key_hosts` | *(empty)* | Addresses (for example your laptop on the tailnet) that may also change API keys. Commands and files stay local only. |
| `PANEL_ALLOWED_HOSTS` | `panel_allowed_hosts` | *(empty)* | Extra host names the panel answers to, comma-separated. IP addresses, single-word names, `*.local` and `*.ts.net` already work. |
| `PANEL_PORT` | `panel_port` | `9010` | Panel port. Authoritative over `PORT`. |
| `LLAMA_SERVER_URL` | `llama_server_url` | `http://127.0.0.1:8080` | llama-server the UI proxies to. |
| `MCP_BRIDGE_URL` | `mcp_bridge_url` | `http://127.0.0.1:9000` | MCP bridge; unavailable is reported, not fatal. |
| `SD_SERVER_URL` | `sd_server_url` | `http://127.0.0.1:1234` | Stable Diffusion server for image models. |
| `ALLOW_ORIGINS` | `allow_origins` | `127.0.0.1:8080`, `localhost:8080`, `127.0.0.1:5173` | Comma-separated origins allowed to call the backend. Add your LAN/tailnet origin here. |
| `MCP_SECRETS_DIR` | `secrets_dir` | `~/.config/mcp-secrets` (platform config dir) | Provider API keys and per-provider state. |
| `PANEL_STATE_DIR` | `state_dir` | same as `secrets_dir` | Usage counters, pinned models, permission mode, pending writes. |
| `NIM_KEY_FILE` | `nim_key_file` | `~/.config/nvidia-nim.key` | NVIDIA NIM key file. |
| `PANEL_REPO_ROOT` | `repo_root` | the checkout containing `panel/` | Root used for defaults and the architecture view. |
| `PANEL_FRONTEND_DIR` | `panel_frontend_dir` | `<repo>/panel/frontend` | Source tree shown in the architecture view. |
| `RAG_CORE_PATH` | `rag_core_path` | `<repo>/MCP/rag` | Directory containing `rag_core.py`. Missing -> RAG routes return 503. |
| `PANEL_UPLOADS_DIR` | `uploads_dir` | `<temp>/llama-panel-<uid>/uploads` | Chat attachment staging. |
| `PANEL_RAG_UPLOADS_DIR` | `rag_uploads_dir` | `<temp>/llama-panel-<uid>/rag-uploads` | RAG document staging. |
| `SERVE_HOST` | `serve_host` | *(empty)* | Second llama.cpp host for pin mirroring. Empty disables ssh/scp. |
| `SERVE_PINS_DIR` | `serve_pins_dir` | `secrets_dir` | Pinned-model directory on `SERVE_HOST`. |
| `SERVE_LLAMA_URL` | `serve_llama_url` | *(empty)* | Router URL to reload after a pin change. |
| `RELAY_CONNECT_TIMEOUT_S` | *(environment only)* | `25` | Seconds one connection attempt to a remote provider may take. |
| `RELAY_CONNECT_RETRIES` | *(environment only)* | `10` | Further attempts when a provider cannot be reached; the chat shows the count under the plan card. |
| `SD_UNIT` | `sd_unit` | *(empty)* | `systemctl --user` unit for sd-server. Linux only; empty hides the power switch. |
| `JOURNAL_UNIT` | `journal_unit` | *(empty)* | journald unit for background tasks. Linux only. |
| `PANEL_WRITE_ROOTS` | `write_roots` | the checkout | `os.pathsep`-separated roots the pending-write confirmation may rename into. Extend deliberately. |

`GET /api/health` returns a `capabilities` map (`rag`, `pin_mirror`,
`sd_control`, `journal`, `gpu_stats`, paths and versions), so the UI and the
troubleshooting steps below can tell *why* a feature is unavailable.

## Using the panel from another machine

By default the panel binds to `127.0.0.1`, so a browser on another computer gets
a `NetworkError`. Either run the installer with `--listen`:

```bash
python3 install.py /path/to/llama.cpp --listen 100.64.0.5
```

which writes `panel_host` and `allow_origins` to `config.json` (other keys are
kept), or set `PANEL_HOST` and `ALLOW_ORIGINS` yourself. Prefer a specific LAN or
Tailscale address over `0.0.0.0`; the panel can read provider keys and run tools.

A panel bound to a specific address listens on `127.0.0.1` as well, on the same
port: `llama-server` relays remote provider models to `127.0.0.1:9010` (or
`LLAMA_PANEL_PORT`), so without it those models fail with `proxy error: Could not
establish connection`. If something else already holds that loopback port, the
panel logs `not listening on 127.0.0.1:9010` and runs on the main address only.

## Changing the port

The prebuilt UI bundle dials **9010**; that is a compile-time contract. The
backend honours any `PANEL_PORT`, but the shipped bundle will not find it.
Either keep 9010, or install with `--build-ui` after setting the port:

```bash
PANEL_PORT=9123 python3 install.py /path/to/llama.cpp --build-ui
```

`install.py --panel-port N` writes `panel_port` to `config.json` and warns that the
prebuilt bundle still dials 9010. Start `llama-server` with `LLAMA_PANEL_PORT=N` too,
so remote provider models are relayed to the new port.

## Running as a service

Templates live in `../examples/`. They are starting points; adjust paths.

**Linux (systemd user unit)** - `../examples/systemd/llama-panel.service`:

```bash
mkdir -p ~/.config/systemd/user
cp examples/systemd/llama-panel.service ~/.config/systemd/user/
# edit WorkingDirectory/ExecStart to your checkout
systemctl --user daemon-reload
systemctl --user enable --now llama-panel.service
```

`../examples/systemd/llama-server-panel.conf` is a drop-in for a `llama-server`
service that exposes `LLAMA_PANEL_PORT` and `LLAMA_PANEL_SECRETS_DIR` to the
C++ pin hooks.

**macOS (launchd)** - `../examples/launchd/com.llamacpp.panel.plist`:

```bash
cp examples/launchd/com.llamacpp.panel.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.llamacpp.panel.plist
```

Replace every `/Users/YOU/...` placeholder first.

**Windows** - `../examples/windows/llama-panel.cmd`; edit `TREE`, then point Task
Scheduler at it ("At log on", "Restart on failure").

## Serving over https

An https page cannot call an http panel, so both have to be published. Where port 9010
can be https as well, publish the UI on 443 and the panel on 9010. Where the plain http
ports must keep working, use another https port and mount the panel under it; the UI
then looks for the panel at `/_panel` on its own origin:

```bash
tailscale serve --bg --https=8444 http://127.0.0.1:8080
tailscale serve --bg --https=8444 --set-path=/_panel http://127.0.0.1:9010
```

The https address is a new origin for the browser: chats come from the shared store,
but settings kept in the browser start fresh there.

## Security

The panel has no login page, but requests from other machines need its token. It can run commands and read files, so:

- a request that is not from this machine (another computer, or a reverse proxy such as `tailscale serve`) is refused with `401` unless it sends the panel token as `Authorization: Bearer <token>`; the live feed (`/api/store/events`) takes it as `?token=` because a browser's EventSource cannot set headers. Only `/api/health` and CORS preflights are open. The token is `PANEL_TOKEN`, or the file `mcp-secrets/panel-token`, created with mode 0600 on first start. Open the UI once as `http://host:8080/#panel-token=<token>` and the browser keeps it;
- it listens on `127.0.0.1` by default; expose it only on a network you trust, or through a VPN;
- running commands, reading or writing files and changing API keys are refused for requests from the network (API keys can be opened to chosen addresses with `PANEL_TRUSTED_KEY_HOSTS`);
- requests under an unknown host name are refused, which stops web pages from reaching it by DNS rebinding;
- a reverse proxy on the same machine must send `X-Forwarded-For` or keep the public `Host`, or its visitors count as local and need no token. The token is not a replacement for the rules above: even with it, commands, file access and `/api/panel/restart` stay local only.
