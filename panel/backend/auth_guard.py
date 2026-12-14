"""Access rules for the panel backend, which has no login of its own.

1. Host: only names that cannot be rebound to this machine by a web page are
   answered (IP addresses, single-label names, *.localhost, *.local, *.ts.net,
   this machine's name, the hosts of ALLOW_ORIGINS and PANEL_ALLOWED_HOSTS).
2. Local only: running commands and reading or writing files on a device,
   restarting the panel, and changing API keys, need a direct loopback
   request. The remote-model relay (/v1/chat/completions) needs a loopback
   client, which llama-server's router always is. Behind a proxy that sets
   forwarding headers, or the 127.0.0.2 bridge, a request is not local.
   API keys alone may also be changed from the addresses in
   PANEL_TRUSTED_KEY_HOSTS (your own laptop on the tailnet, say); commands
   and files stay local only.
3. Writes from a web page need an allowed origin.
4. Token: a request that is not local (another machine, a reverse proxy such as
   `tailscale serve`) must carry the panel token as `Authorization: Bearer ...`.
   The live feed (/api/store/events) is an EventSource, which cannot set
   headers, so it alone may pass the token as `?token=`. Local requests (this
   machine's own browser, the MCP servers, llama-server's relay) need none.
   The token is read from PANEL_TOKEN / `panel_token`, else from a file that is
   created on first start (see load_token).
"""

import hmac
import ipaddress
import os
import secrets
import socket
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from starlette.responses import JSONResponse

_LOCAL = {"127.0.0.1", "::1"}
_LOOPBACK_NAMES = {"localhost", "127.0.0.1", "::1"}
_FORWARDED = ("forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip")
_SAFE_SUFFIXES = (".localhost", ".local", ".ts.net")
# Shell and file access on a device, and stopping the panel: only this
# machine's own tools (the MCP servers, deploy.sh); never a web page.
_LOCAL_ONLY = ("/api/remote/exec", "/api/remote/write", "/api/remote/read", "/api/panel/restart")
# The relay spends the stored API keys. Only llama-server's router calls it, from loopback and without the browser's Origin, so other addresses are refused.
_LOOPBACK_ONLY = ("/v1/chat/completions",)
# Open without a token for a remote caller: a CORS preflight carries no
# credentials, and the health check only says what is installed.
_TOKEN_FREE_PATHS = ("/api/health",)
# The one path whose token may travel in the query string (EventSource).
_TOKEN_QUERY_PATHS = ("/api/store/events",)


def load_token(explicit="", token_file=None):
    """The panel token: `explicit` if set, else the contents of `token_file`,
    creating that file (mode 0600) with a fresh random token on first use."""
    explicit = (explicit or "").strip()
    if explicit:
        return explicit
    if token_file is None:
        return ""
    path = Path(token_file)
    try:
        existing = path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    except OSError:
        pass
    token = secrets.token_urlsafe(32)
    path.parent.mkdir(parents=True, exist_ok=True)
    # create with 0600 from the start so the token is never world-readable
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(token + "\n")
    return token


def _bearer(headers, scope):
    auth = headers.get("authorization", "")
    if auth[:7].lower() == "bearer ":
        return auth[7:].strip()
    if scope["path"].rstrip("/") in _TOKEN_QUERY_PATHS:
        for pair in scope.get("query_string", b"").decode("latin-1").split("&"):
            key, _, value = pair.partition("=")
            if key == "token":
                return value
    return ""


def _hostname(netloc):
    try:
        return (urlsplit("//" + netloc).hostname or "").rstrip(".")
    except ValueError:
        return ""


class Guard:
    def __init__(self, app, allow_origins=(), allowed_hosts=(), trusted_key_hosts=(), token=""):
        self.app = app
        self.token = (token or "").strip()
        self.trusted_key_hosts = {str(a).strip() for a in trusted_key_hosts if str(a).strip()}
        self.allow = set(allow_origins)
        names = [urlsplit(o).hostname for o in self.allow] + list(allowed_hosts)
        names += [socket.gethostname(), socket.getfqdn()]
        self.hosts = {n.lower().rstrip(".") for n in names if n}

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope["headers"]}
            reason = self._refuse(scope, headers)
            if reason:
                status = 401 if reason.startswith("token") else 403
                return await JSONResponse({"error": reason}, status_code=status)(scope, receive, send)
        return await self.app(scope, receive, send)

    def _known_host(self, name):
        if not name:
            return False
        try:
            ipaddress.ip_address(name)
            return True
        except ValueError:
            return "." not in name or name.endswith(_SAFE_SUFFIXES) or name in self.hosts

    def _refuse(self, scope, headers):
        path, method = scope["path"].rstrip("/"), scope.get("method", "GET")
        host = _hostname(headers.get("host", ""))
        if not self._known_host(host):
            return f"unknown host {host!r}; add it to PANEL_ALLOWED_HOSTS"
        local = (
            (scope.get("client") or ("",))[0] in _LOCAL
            and host in _LOOPBACK_NAMES
            and not any(name in headers for name in _FORWARDED)
        )
        origin = headers.get("origin")
        if self.token and not local and method != "OPTIONS" and path not in _TOKEN_FREE_PATHS:
            if not hmac.compare_digest(_bearer(headers, scope).encode(), self.token.encode()):
                return "token required: send the panel token as 'Authorization: Bearer <token>'"
        if path in _LOCAL_ONLY and (not local or origin is not None):
            return "this endpoint is only available to local tools"
        if path in _LOOPBACK_ONLY and (scope.get("client") or ("",))[0] not in _LOCAL:
            return "this endpoint is only available to llama-server on this machine"
        if method in ("GET", "HEAD", "OPTIONS"):
            return None
        if path.startswith("/api/secrets/") and not local:
            client = (scope.get("client") or ("",))[0]
            trusted = client in self.trusted_key_hosts and not any(n in headers for n in _FORWARDED)
            if not trusted:
                return "API keys can only be changed from this machine (or an address in PANEL_TRUSTED_KEY_HOSTS)"
        # Browsers always send Origin on cross-site writes; refuse unknown pages.
        if origin and origin not in self.allow and urlsplit(origin).netloc != headers.get("host"):
            return "origin not allowed"
        return None


def _origin(url):
    parts = urlsplit(str(url))
    return (parts.scheme, parts.netloc)


def install_llama_key(*llama_urls):
    """Send LLAMA_API_KEY on the panel's own /models calls to llama-server."""
    key = os.environ.get("LLAMA_API_KEY", "").strip()
    targets = {_origin(u) for u in llama_urls if u}
    if not key or not targets:
        return
    original = httpx.AsyncClient.send

    async def send(self, request, *args, **kwargs):
        path = request.url.path
        if _origin(request.url) in targets and (path == "/models" or path.startswith("/models/")):
            request.headers.setdefault("Authorization", f"Bearer {key}")
        return await original(self, request, *args, **kwargs)

    httpx.AsyncClient.send = send
