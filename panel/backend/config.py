"""Portable configuration for the integrations panel backend.

One place decides where secrets and state live, which optional services the
panel talks to, and which features this machine actually has. Every value can
come from a JSON file, an environment variable, or the default below.

The defaults deliberately reproduce the original Linux deployment: the
secrets directory is ``~/.config/mcp-secrets`` (or ``$XDG_CONFIG_HOME``), the
panel listens on 9010, and the per-provider state files sit next to the keys.
That keeps an existing tree working unchanged while giving a packaged install
on macOS or Windows sane per-user locations.

Precedence, highest first: environment variable, config file value, default.

The config file is ``$PANEL_CONFIG_DIR/config.json`` (default
``<platform config>/llama-panel/config.json``) and is optional. Its keys are
the lower-case names of the constants below, e.g. ``{"panel_port": 9010,
"serve_host": "myserver"}``.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
from pathlib import Path

# panel/backend/config.py -> panel/ -> <llama.cpp checkout>
PACKAGE_DIR = Path(__file__).resolve().parent
PANEL_DIR = PACKAGE_DIR.parent
DEFAULT_REPO_ROOT = PANEL_DIR.parent


def _platform_config_base() -> Path:
    if sys.platform == "win32":
        base = os.environ.get("APPDATA")
        return Path(base) if base else Path.home() / "AppData" / "Roaming"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support"
    return Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))


# Keep equal to package_version in VERSION and overlay/manifest.json (tests/test_overlay.py checks it). The panel ships without VERSION.
PANEL_VERSION = "0.2.0"

# An explicit PANEL_CONFIG_DIR relocates config, secrets and state together, so a test install touches nothing in the real ~/.config/mcp-secrets.
_EXPLICIT_CONFIG_DIR = os.environ.get("PANEL_CONFIG_DIR")
CONFIG_DIR = (
    Path(_EXPLICIT_CONFIG_DIR)
    if _EXPLICIT_CONFIG_DIR
    else _platform_config_base() / "llama-panel"
)
CONFIG_FILE = CONFIG_DIR / "config.json"
_CONFIG_BASE = CONFIG_DIR if _EXPLICIT_CONFIG_DIR else _platform_config_base()


def _read_config_file() -> dict:
    try:
        data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


_FILE = _read_config_file()


def _get(env: str, key: str, default):
    """Environment wins, then the config file, then the default.

    Empty environment values count as unset for strings: ``SERVE_HOST=`` is the
    documented way to turn an optional integration off.
    """
    if env in os.environ:
        value = os.environ[env]
        if not (isinstance(value, str) and value.strip() == "" and default not in (None, "")):
            return value
    if key in _FILE:
        return _FILE[key]
    return default


def _path(env: str, key: str, default: Path) -> Path:
    return Path(str(_get(env, key, str(default)))).expanduser()


def _int(env: str, key: str, default: int) -> int:
    try:
        return int(_get(env, key, default))
    except (TypeError, ValueError):
        return default


# --- where things live -------------------------------------------------------

SECRETS_DIR = _path(
    "MCP_SECRETS_DIR", "secrets_dir", _CONFIG_BASE / "mcp-secrets"
)
# Per-provider state (usage counters, pins, permission mode, pending writes). Defaults to the secrets directory, one place to back up.
STATE_DIR = _path("PANEL_STATE_DIR", "state_dir", SECRETS_DIR)

# NIM's key has always lived outside the mcp-secrets directory on the reference
# host; keep that default and let NIM_KEY_FILE / config move it.
NIM_KEY_FILE = _path(
    "NIM_KEY_FILE", "nim_key_file", _CONFIG_BASE / "nvidia-nim.key"
)

REPO_ROOT = _path("PANEL_REPO_ROOT", "repo_root", DEFAULT_REPO_ROOT)
PANEL_FRONTEND_DIR = _path(
    "PANEL_FRONTEND_DIR", "panel_frontend_dir", REPO_ROOT / "panel" / "frontend"
)

def _private_tmp() -> Path:
    """This user's staging directory under the system temp dir, mode 0700.

    A shared name (/tmp/llama-panel) let other local users read pasted images,
    or create the directory first (or a symlink by that name) and receive the
    writes. The name is per user, and one that exists but is not ours, or is a
    symlink, is not used: this process gets a fresh random directory instead.
    Windows' temp dir is already per user.
    """
    base = Path(tempfile.gettempdir())
    if os.name == "nt":
        return base / "llama-panel"
    path = base / f"llama-panel-{os.getuid()}"
    try:
        path.mkdir(mode=0o700, exist_ok=True)
        info = os.lstat(path)
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError(f"{path} is not this user's directory")
        os.chmod(path, 0o700)
        return path
    except OSError:
        return Path(tempfile.mkdtemp(prefix="llama-panel-"))


_TMP = _private_tmp()
UPLOADS_DIR = _path("PANEL_UPLOADS_DIR", "uploads_dir", _TMP / "uploads")
RAG_UPLOADS_DIR = _path("PANEL_RAG_UPLOADS_DIR", "rag_uploads_dir", _TMP / "rag-uploads")

# --- network ----------------------------------------------------------------

_HOST = _get("PANEL_HOST", "panel_host", os.environ.get("HOST") or "127.0.0.1")

# PANEL_PORT is authoritative: the reference systemd unit sets both PANEL_PORT
# and PORT to different values, and the panel port is the one the UI dials.
if os.environ.get("PANEL_PORT") not in (None, ""):
    _PORT_DEFAULT = os.environ["PANEL_PORT"]
elif "panel_port" in _FILE:
    _PORT_DEFAULT = _FILE["panel_port"]
else:
    _PORT_DEFAULT = os.environ.get("PORT") or "9010"

PANEL_HOST = str(_HOST)
PANEL_PORT = _int("PANEL_PORT", "panel_port", int(_PORT_DEFAULT))


def listen_addresses(host: str) -> list[str]:
    """Every address the panel listens on.

    llama-server relays remote provider models to 127.0.0.1:PANEL_PORT, so a
    panel bound to one other address (a Tailscale or LAN IP) also listens on
    loopback; otherwise those models fail with "proxy error". A wildcard
    address (0.0.0.0, ::) already includes loopback.
    """
    host = (host or "").strip()
    if host in ("", "0.0.0.0", "::", "127.0.0.1", "localhost", "::1"):
        return [host or "127.0.0.1"]
    return [host, "127.0.0.1"]


PANEL_LISTEN = listen_addresses(PANEL_HOST)

# Extra host names the panel answers to (a LAN domain, a reverse proxy name).
_HOSTS = _get("PANEL_ALLOWED_HOSTS", "panel_allowed_hosts", "")
PANEL_ALLOWED_HOSTS = (
    [str(item) for item in _HOSTS]
    if isinstance(_HOSTS, (list, tuple))
    else [item.strip() for item in str(_HOSTS).split(",") if item.strip()]
)

# Shared secret for requests that do not come from this machine. Empty means
# "use (and create) the token file next to the other secrets".
PANEL_TOKEN = str(_get("PANEL_TOKEN", "panel_token", "") or "").strip()
PANEL_TOKEN_FILE = SECRETS_DIR / "panel-token"

# Addresses that may change API keys although they are not this machine (your
# laptop on the tailnet). Empty by default: keys are local only.
_TRUSTED = _get("PANEL_TRUSTED_KEY_HOSTS", "trusted_key_hosts", "")
PANEL_TRUSTED_KEY_HOSTS = (
    [str(item) for item in _TRUSTED]
    if isinstance(_TRUSTED, (list, tuple))
    else [item.strip() for item in str(_TRUSTED).split(",") if item.strip()]
)

# The port llama-server listens on, for the two defaults below. The release
# launchers set it; an explicit URL, origin list or config file still wins.
_UI_PORT = os.environ.get("LLAMA_UI_PORT", "8080")

LLAMA_SERVER_URL = str(
    _get("LLAMA_SERVER_URL", "llama_server_url", f"http://127.0.0.1:{_UI_PORT}")
).rstrip("/")
MCP_BRIDGE_URL = str(
    _get("MCP_BRIDGE_URL", "mcp_bridge_url", "http://127.0.0.1:9000")
).rstrip("/")
SD_SERVER_URL = str(
    _get("SD_SERVER_URL", "sd_server_url", "http://127.0.0.1:1234")
).rstrip("/")

_ALLOW = _get(
    "ALLOW_ORIGINS",
    "allow_origins",
    f"http://127.0.0.1:{_UI_PORT},http://localhost:{_UI_PORT},http://127.0.0.1:5173",
)
if isinstance(_ALLOW, (list, tuple)):
    ALLOW_ORIGINS = [str(item) for item in _ALLOW]
else:
    ALLOW_ORIGINS = [item.strip() for item in str(_ALLOW).split(",") if item.strip()]

# --- optional integrations ---------------------------------------------------

# A second llama.cpp host whose pin files are mirrored and whose router is reloaded after a pin change. Empty (default) means this host only; nothing shells out to ssh.
SERVE_HOST = str(_get("SERVE_HOST", "serve_host", "") or "")
SERVE_PINS_DIR = str(
    _get("SERVE_PINS_DIR", "serve_pins_dir", SECRETS_DIR) or ""
)
SERVE_LLAMA_URL = str(
    _get("SERVE_LLAMA_URL", "serve_llama_url", "") or ""
).rstrip("/")

# systemd user unit for sd-server. Empty disables the power switch.
SD_UNIT = str(_get("SD_UNIT", "sd_unit", "") or "")
# journald unit to read background tasks from. Empty disables that view.
JOURNAL_UNIT = str(_get("JOURNAL_UNIT", "journal_unit", "") or "")

# Optional RAG core, in the checkout's MCP/rag directory (needs numpy; not shipped). If missing, the RAG routes answer 503 with a reason.
_RAG_DEFAULT = REPO_ROOT / "MCP" / "rag"
RAG_CORE_PATH = _path("RAG_CORE_PATH", "rag_core_path", _RAG_DEFAULT)

# Optional RAG storage root; rag_core itself reads RAG_DATA_DIR. This backend
# only uses it for the upload staging directory, so it is not exported here.

# The paths the panel's "confirm pending write" endpoint may rename into. The
# default is the checkout itself; add more roots only deliberately.
_WRITE_ROOTS = _get(
    "PANEL_WRITE_ROOTS", "write_roots", str(REPO_ROOT)
)
if isinstance(_WRITE_ROOTS, (list, tuple)):
    _WRITE_ROOT_LIST = [str(Path(str(p)).expanduser()) for p in _WRITE_ROOTS]
else:
    _WRITE_ROOT_LIST = [
        str(Path(p).expanduser())
        for p in str(_WRITE_ROOTS).split(os.pathsep)
        if p.strip()
    ]
WRITE_ROOTS = tuple(_WRITE_ROOT_LIST)

# --- capability report -------------------------------------------------------


def capabilities() -> dict:
    """What this installation can actually do, for /api/health and the docs."""
    return {
        "rag": {
            "available": RAG_CORE_PATH.is_dir()
            and (RAG_CORE_PATH / "rag_core.py").is_file(),
            "path": str(RAG_CORE_PATH),
            "why": "rag_core.py not found (set RAG_CORE_PATH or install MCP/rag)",
        },
        "pin_mirror": {
            "available": bool(SERVE_HOST),
            "host": SERVE_HOST,
            "why": "SERVE_HOST is empty",
        },
        "sd_control": {
            "available": bool(SD_UNIT) and sys.platform.startswith("linux"),
            "unit": SD_UNIT,
            "why": "SD_UNIT is empty or this is not Linux",
        },
        "journal": {
            "available": bool(JOURNAL_UNIT) and sys.platform.startswith("linux"),
            "unit": JOURNAL_UNIT,
            "why": "JOURNAL_UNIT is empty or this is not Linux",
        },
        "gpu_stats": {
            "available": os.name != "nt" and bool(_which("nvidia-smi")),
            "vendor": "nvidia",
        },
        "platform": sys.platform,
        "python": sys.version.split()[0],
        "repo_root": str(REPO_ROOT),
        "secrets_dir": str(SECRETS_DIR),
        "state_dir": str(STATE_DIR),
        "panel_origin": f"http://{PANEL_HOST}:{PANEL_PORT}",
    }


def _which(name: str) -> str | None:
    from shutil import which

    return which(name)
