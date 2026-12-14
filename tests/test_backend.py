#!/usr/bin/env python3
"""Backend configuration and ASGI tests.

Run inside the backend venv, from the package root:

    .venv/bin/python -m unittest tests.test_backend -v

The ASGI tests use httpx's in-memory transport: no socket is opened, no
provider is called and no real user data is read. PANEL_CONFIG_DIR points at a
temporary directory, which relocates config, secrets and state together.
"""

from __future__ import annotations

import asyncio
import importlib.util
import subprocess
import itertools
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PACKAGE = Path(__file__).resolve().parent.parent
BACKEND = PACKAGE / "panel" / "backend"
CONFIG_PY = BACKEND / "config.py"

# Two home-directory needles, assembled so this file does not contain the
# literal strings the package-wide test forbids.
FORBIDDEN = ("/home/" + "use", "/home/" + "murad")

_counter = itertools.count()


def load_config(env: dict[str, str], platform: str = "linux"):
    """Execute a fresh config.py under exactly this environment."""
    name = f"panel_config_under_test_{next(_counter)}"
    spec = importlib.util.spec_from_file_location(name, CONFIG_PY)
    module = importlib.util.module_from_spec(spec)
    # Path.home() reads USERPROFILE on Windows, with no HOME fallback. Give it the test's HOME, or this user's home, so Linux/macOS layout tests pass on Windows.
    env = {"USERPROFILE": env.get("HOME") or os.path.expanduser("~"), **env}
    with mock.patch.dict(os.environ, env, clear=True), \
            mock.patch.object(sys, "platform", platform):
        spec.loader.exec_module(module)
    return module


class ConfigDirTests(unittest.TestCase):
    def test_linux_uses_xdg(self) -> None:
        cfg = load_config({
            "HOME": "/home/alice",
            "XDG_CONFIG_HOME": "/home/alice/.config",
        })
        self.assertEqual(cfg.CONFIG_DIR, Path("/home/alice/.config/llama-panel"))
        self.assertEqual(cfg.SECRETS_DIR, Path("/home/alice/.config/mcp-secrets"))
        self.assertEqual(cfg.STATE_DIR, cfg.SECRETS_DIR)

    def test_linux_without_xdg_falls_back_to_dot_config(self) -> None:
        cfg = load_config({"HOME": "/home/alice"})
        self.assertEqual(cfg.CONFIG_DIR, Path("/home/alice/.config/llama-panel"))

    def test_macos_uses_application_support(self) -> None:
        mac_home = "/" + "Users/alice"
        cfg = load_config({"HOME": mac_home}, platform="darwin")
        base = Path(mac_home) / "Library" / "Application Support"
        self.assertEqual(cfg.CONFIG_DIR, base / "llama-panel")
        self.assertEqual(cfg.SECRETS_DIR, base / "mcp-secrets")

    def test_windows_uses_appdata(self) -> None:
        appdata = "C:" + "\\Users\\alice\\AppData\\Roaming"
        cfg = load_config({"APPDATA": appdata}, platform="win32")
        self.assertTrue(str(cfg.CONFIG_DIR).endswith("llama-panel"))
        self.assertIn("Roaming", str(cfg.CONFIG_DIR))

    def test_explicit_config_dir_relocates_everything(self) -> None:
        cfg = load_config({"PANEL_CONFIG_DIR": "/tmp/panel-profile"})
        self.assertEqual(cfg.CONFIG_DIR, Path("/tmp/panel-profile"))
        self.assertEqual(cfg.SECRETS_DIR, Path("/tmp/panel-profile/mcp-secrets"))
        self.assertEqual(cfg.STATE_DIR, Path("/tmp/panel-profile/mcp-secrets"))
        self.assertEqual(cfg.NIM_KEY_FILE, Path("/tmp/panel-profile/nvidia-nim.key"))
        self.assertEqual(cfg.CONFIG_FILE, Path("/tmp/panel-profile/config.json"))

    def test_empty_path_value_means_default(self) -> None:
        cfg = load_config({
            "PANEL_CONFIG_DIR": "/tmp/panel-profile",
            "MCP_SECRETS_DIR": "",
            "PANEL_STATE_DIR": "",
        })
        self.assertEqual(cfg.SECRETS_DIR, Path("/tmp/panel-profile/mcp-secrets"))
        self.assertEqual(cfg.STATE_DIR, cfg.SECRETS_DIR)


class PortTests(unittest.TestCase):
    def test_panel_port_beats_port(self) -> None:
        cfg = load_config({"PANEL_PORT": "9011", "PORT": "9010"})
        self.assertEqual(cfg.PANEL_PORT, 9011)

    def test_port_is_used_when_panel_port_is_absent(self) -> None:
        cfg = load_config({"PORT": "9012"})
        self.assertEqual(cfg.PANEL_PORT, 9012)

    def test_default_is_9010(self) -> None:
        self.assertEqual(load_config({}).PANEL_PORT, 9010)

    def test_config_file_value_is_used(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "config.json").write_text(json.dumps({"panel_port": 9131}))
            cfg = load_config({"PANEL_CONFIG_DIR": tmp})
        self.assertEqual(cfg.PANEL_PORT, 9131)

    def test_environment_beats_config_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "config.json").write_text(json.dumps({"panel_port": 9131}))
            cfg = load_config({"PANEL_CONFIG_DIR": tmp, "PANEL_PORT": "9020"})
        self.assertEqual(cfg.PANEL_PORT, 9020)

    def test_host_defaults_and_overrides(self) -> None:
        self.assertEqual(load_config({}).PANEL_HOST, "127.0.0.1")
        self.assertEqual(load_config({"HOST": "0.0.0.0"}).PANEL_HOST, "0.0.0.0")
        self.assertEqual(
            load_config({"HOST": "0.0.0.0", "PANEL_HOST": "127.0.0.1"}).PANEL_HOST,
            "127.0.0.1",
        )

    def test_a_specific_address_also_listens_on_loopback(self) -> None:
        # llama-server relays remote models to 127.0.0.1:PANEL_PORT
        self.assertEqual(load_config({}).PANEL_LISTEN, ["127.0.0.1"])
        self.assertEqual(load_config({"PANEL_HOST": "0.0.0.0"}).PANEL_LISTEN, ["0.0.0.0"])
        self.assertEqual(load_config({"PANEL_HOST": "::"}).PANEL_LISTEN, ["::"])
        self.assertEqual(
            load_config({"PANEL_HOST": "100.64.0.7"}).PANEL_LISTEN, ["100.64.0.7", "127.0.0.1"]
        )
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "config.json").write_text(json.dumps({"panel_host": "192.168.1.20"}))
            cfg = load_config({"PANEL_CONFIG_DIR": tmp})
        self.assertEqual(cfg.PANEL_LISTEN, ["192.168.1.20", "127.0.0.1"])

    def test_serve_host_defaults_empty(self) -> None:
        self.assertEqual(load_config({}).SERVE_HOST, "")
        self.assertEqual(load_config({"SERVE_HOST": "myserver"}).SERVE_HOST, "myserver")


class OptionalBackendTests(unittest.TestCase):
    def test_rag_reports_unavailable_when_core_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = load_config({
                "PANEL_CONFIG_DIR": tmp,
                "RAG_CORE_PATH": str(Path(tmp) / "no-rag-here"),
            })
            caps = cfg.capabilities()
        self.assertFalse(caps["rag"]["available"])
        self.assertIn("rag_core.py", caps["rag"]["why"])

    def test_linux_only_features_are_off_by_default(self) -> None:
        caps = load_config({}).capabilities()
        self.assertFalse(caps["sd_control"]["available"])
        self.assertFalse(caps["journal"]["available"])
        self.assertFalse(caps["pin_mirror"]["available"])


# ASGI smoke tests: import the real server with an isolated config directory.

try:
    import httpx  # noqa: E402
except ImportError:  # pragma: no cover - only when run outside the venv
    raise unittest.SkipTest(
        "httpx is missing; run this file with panel/backend/.venv/bin/python"
    )

_TMP = tempfile.TemporaryDirectory(prefix="panel-backend-test-")
_CONFIG_DIR = Path(_TMP.name) / "config"
os.environ.update({
    "PANEL_CONFIG_DIR": str(_CONFIG_DIR),
    "PANEL_PORT": "9010",
    "PANEL_HOST": "127.0.0.1",
    "LLAMA_SERVER_URL": "http://127.0.0.1:9",
    "MCP_BRIDGE_URL": "http://127.0.0.1:9",
    "SD_SERVER_URL": "http://127.0.0.1:9",
    "SERVE_HOST": "",
    "SD_UNIT": "",
    "JOURNAL_UNIT": "",
    "RAG_CORE_PATH": str(Path(_TMP.name) / "no-rag"),
})
for _key in ("MCP_SECRETS_DIR", "PANEL_STATE_DIR", "NIM_KEY_FILE", "ALLOW_ORIGINS"):
    os.environ.pop(_key, None)
sys.path.insert(0, str(BACKEND))
import panel_catalogs  # noqa: E402
import panel_core  # noqa: E402
import panel_model_info  # noqa: E402
import panel_pins  # noqa: E402
import panel_rag_routes  # noqa: E402
import panel_remote  # noqa: E402
import panel_uploads  # noqa: E402
import panel_relay  # noqa: E402
import server  # noqa: E402


def call(method: str, path: str, **kwargs):
    async def go():
        transport = httpx.ASGITransport(app=server.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:9010") as client:
            return await client.request(method, path, **kwargs)

    return asyncio.run(go())


def tearDownModule() -> None:
    _TMP.cleanup()


class HealthTests(unittest.TestCase):
    def test_health_reports_capabilities(self) -> None:
        response = call("GET", "/api/health")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["panel_origin"], "http://127.0.0.1:9010")
        caps = body["capabilities"]
        for key in ("rag", "pin_mirror", "sd_control", "journal", "gpu_stats"):
            self.assertIn(key, caps)
        self.assertFalse(caps["rag"]["available"])
        self.assertFalse(caps["pin_mirror"]["available"])
        self.assertTrue(str(caps["secrets_dir"]).startswith(str(_CONFIG_DIR)))

    def test_degraded_endpoints_still_answer(self) -> None:
        for path in ("/api/secrets", "/api/dashboard", "/api/usage-summary",
                     "/api/usage-history", "/api/background-tasks",
                     "/api/sd-server", "/api/architecture.mmd"):
            with self.subTest(path=path):
                response = call("GET", path)
                self.assertEqual(response.status_code, 200, response.text)

    def test_background_tasks_is_empty_without_a_journal_unit(self) -> None:
        body = call("GET", "/api/background-tasks").json()
        self.assertEqual(body["tasks"], [])
        self.assertEqual(body["relay"], [])
        self.assertEqual(body["model_loads"], [])

    def test_sd_control_is_unavailable_not_broken(self) -> None:
        response = call("POST", "/api/sd-server/control", json={"action": "start"})
        self.assertEqual(response.status_code, 503)
        body = response.json()
        self.assertFalse(body["available"])
        self.assertIn("SD_UNIT", body["error"])

    def test_local_models_is_not_taken_for_a_provider(self) -> None:
        # the router is unreachable here, which is the local handler's own answer
        response = call("GET", "/api/local/models")
        self.assertEqual(response.status_code, 502, response.text)
        self.assertIn("router unreachable", response.json()["error"])
        self.assertNotEqual(call("GET", "/api/claude/models").status_code, 502)

    def test_remote_presets_are_not_counted_as_local_files(self) -> None:
        rows = server.local_hf._rows({"data": [
            {"id": "evren/glm-5.3", "source": "remote"},
            {"id": "someprovider/model", "source": "remote"},
            {"id": "nim/x"},
            {"id": "org/model-GGUF:Q4_K_M", "source": "preset"},
        ]})
        self.assertEqual([r["id"] for r in rows if not r["remote"]], ["org/model-GGUF:Q4_K_M"])

    def test_provider_usage_needs_a_model(self) -> None:
        self.assertEqual(call("GET", "/api/provider-usage").status_code, 404)

    def test_all_six_rag_routes_degrade_to_503(self) -> None:
        routes = [
            ("GET", "/api/rag/collections", None),
            ("POST", "/api/rag/collections", {"name": "x"}),
            ("GET", "/api/rag/collections/c1", None),
            ("DELETE", "/api/rag/collections/c1", None),
            ("POST", "/api/rag/collections/c1/documents", None),
            ("DELETE", "/api/rag/collections/c1/documents/d1", None),
        ]
        for method, path, payload in routes:
            with self.subTest(method=method, path=path):
                kwargs = {"json": payload} if payload is not None else {}
                response = call(method, path, **kwargs)
                self.assertEqual(response.status_code, 503, response.text)
                self.assertIn("RAG is not available", response.json()["error"])

    def test_cors_allows_the_local_llama_server(self) -> None:
        response = call("GET", "/api/health", headers={"Origin": "http://127.0.0.1:8080"})
        self.assertEqual(response.headers.get("access-control-allow-origin"),
                         "http://127.0.0.1:8080")


class ServeMirrorTests(unittest.TestCase):
    def test_empty_serve_host_never_shells_out(self) -> None:
        self.assertEqual(panel_core.SERVE_HOST, "")
        with mock.patch.object(subprocess, "run") as run:
            panel_pins._sync_pins_to_serve()
        run.assert_not_called()

    def test_configured_serve_host_mirrors(self) -> None:
        with mock.patch.object(panel_pins, "SERVE_HOST", "serve-host"), \
                mock.patch.object(panel_pins, "SERVE_PINS_DIR", "/tmp/pins"), \
                mock.patch.object(subprocess, "run") as run:
            panel_pins._sync_pins_to_serve()
        run.assert_called()
        self.assertIn("ssh", run.call_args_list[0].args[0][0])

    def test_the_pins_directory_is_quoted_for_the_remote_shell(self) -> None:
        with mock.patch.object(panel_pins, "SERVE_HOST", "serve-host"), \
                mock.patch.object(panel_pins, "SERVE_PINS_DIR", "/tmp/my pins; echo x"), \
                mock.patch.object(subprocess, "run") as run:
            panel_pins._sync_pins_to_serve()
        self.assertEqual(run.call_args_list[0].args[0][-1], "mkdir -p '/tmp/my pins; echo x'")


class DataIsolationTests(unittest.TestCase):
    def test_secrets_and_state_live_under_the_config_dir(self) -> None:
        self.assertTrue(str(server.config.SECRETS_DIR).startswith(str(_CONFIG_DIR)))
        self.assertTrue(str(server.config.STATE_DIR).startswith(str(_CONFIG_DIR)))
        for path in panel_core.SECRET_FILES.values():
            self.assertTrue(str(path).startswith(str(_CONFIG_DIR)), path)

    def test_chmod_helper_is_not_recursive(self) -> None:
        with tempfile.NamedTemporaryFile() as handle:
            panel_core._chmod_600(Path(handle.name))
            self.assertTrue(Path(handle.name).exists())

    def test_packaged_backend_has_no_reference_host_paths(self) -> None:
        for path in BACKEND.rglob("*"):
            if not path.is_file() or "__pycache__" in path.parts:
                continue
            try:
                text = path.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue
            for needle in FORBIDDEN:
                self.assertNotIn(needle, text, f"{path.name} contains {needle}")

    @unittest.skipIf(os.name == "nt", "the temp dir is per user on Windows")
    def test_staging_dir_is_private_to_this_user(self) -> None:
        tmp = server.config._TMP
        info = os.lstat(tmp)
        self.assertEqual(info.st_uid, os.getuid())
        self.assertEqual(info.st_mode & 0o777, 0o700, oct(info.st_mode))

    @unittest.skipIf(os.name == "nt", "POSIX ownership check")
    def test_a_staging_dir_planted_by_someone_else_is_not_used(self) -> None:
        planted = Path(_TMP.name) / "planted"
        planted.mkdir()
        target = Path(tempfile.gettempdir()) / f"llama-panel-{os.getuid()}"
        with mock.patch.object(server.config.tempfile, "gettempdir", return_value=_TMP.name), \
                mock.patch.object(server.config.os, "getuid", return_value=os.getuid() + 1):
            # the directory exists (made by "us" a moment ago) but is owned by
            # a different uid from the one this process now reports
            (Path(_TMP.name) / f"llama-panel-{os.getuid() + 1}").symlink_to(planted)
            chosen = server.config._private_tmp()
        self.assertNotEqual(chosen.resolve(), planted.resolve())
        self.assertTrue(chosen.name.startswith("llama-panel-"))
        self.assertNotEqual(chosen, target)
        chosen.rmdir()


class UploadAndExecTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="uploads-", dir=_TMP.name))
        patcher = mock.patch.object(panel_uploads, "UPLOAD_DIR", self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_pasted_image_is_stored(self) -> None:
        response = call("POST", "/api/upload-image", files={"file": ("shot.png", b"\x89PNG data", "image/png")})
        self.assertEqual(response.status_code, 200, response.text)
        stored = Path(response.json()["path"])
        self.assertEqual(stored.parent, self.dir)
        self.assertEqual(stored.read_bytes(), b"\x89PNG data")

    def test_an_oversized_image_is_refused_and_not_stored(self) -> None:
        with mock.patch.object(panel_uploads, "_MAX_IMAGE_BYTES", 1024):
            # framing slack is 64 KiB, so this passes the header check and is
            # caught while reading the part
            response = call("POST", "/api/upload-image", files={"file": ("big.png", b"x" * 4096, "image/png")})
            self.assertEqual(response.status_code, 413, response.text)
            # a declared length far over the cap is refused before parsing
            response = call("POST", "/api/upload-image", files={"file": ("big.png", b"x" * 200_000, "image/png")})
            self.assertEqual(response.status_code, 413, response.text)
        self.assertEqual(list(self.dir.iterdir()), [])

    def test_exec_quotes_the_working_directory(self) -> None:
        seen = {}

        def fake_run(device, argv, timeout=0):
            seen["argv"] = argv
            return {"code": 0, "stdout": "", "stderr": ""}

        entry = {"name": "box", "ssh": "box", "roots": ["/srv/my projects"]}
        with mock.patch.object(panel_remote, "_remote_entry", return_value=entry), \
                mock.patch.object(panel_remote, "_remote_run", side_effect=fake_run):
            response = call("POST", "/api/remote/exec",
                            json={"device": "box", "command": "ls", "cwd": "/srv/my projects/a b"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(seen["argv"], ["bash", "-lc", "cd '/srv/my projects/a b' && ls"])

    def test_exec_timeout_is_validated_and_bounded(self) -> None:
        seen = {}

        def fake_run(device, argv, timeout=0):
            seen["timeout"] = timeout
            return {"code": 0, "stdout": "", "stderr": ""}

        entry = {"name": "box", "ssh": "box", "roots": ["/srv"]}
        with mock.patch.object(panel_remote, "_remote_entry", return_value=entry), \
                mock.patch.object(panel_remote, "_remote_run", side_effect=fake_run):
            bad = call("POST", "/api/remote/exec", json={"device": "box", "command": "ls", "timeout": "soon"})
            self.assertEqual(bad.status_code, 400, bad.text)
            call("POST", "/api/remote/exec", json={"device": "box", "command": "ls", "timeout": 10**9})
            self.assertEqual(seen["timeout"], panel_remote.REMOTE_MAX_TIMEOUT)

    def test_an_oversized_rag_document_is_refused_and_not_stored(self) -> None:
        class FakeRag:
            class RagError(Exception):
                pass

            @staticmethod
            def get_collection(collection_id):
                return {"id": collection_id}

        with mock.patch.object(panel_rag_routes, "_rag", return_value=(FakeRag, None)), \
                mock.patch.object(panel_rag_routes, "_MAX_DOCUMENT_BYTES", 1024), \
                mock.patch.object(panel_rag_routes.config, "RAG_UPLOADS_DIR", self.dir):
            small = call("POST", "/api/rag/collections/c1/documents", files={"file": ("big.txt", b"x" * 4096)})
            self.assertEqual(small.status_code, 413, small.text)
            declared = call("POST", "/api/rag/collections/c1/documents", files={"file": ("big.txt", b"x" * 200_000)})
            self.assertEqual(declared.status_code, 413, declared.text)
        self.assertEqual(list(self.dir.iterdir()), [])


class _Browser:
    """The part of a Starlette request the connect loop looks at."""

    def __init__(self, gone: bool = False) -> None:
        self.gone = gone

    async def is_disconnected(self) -> bool:
        return self.gone


class _Upstream:
    """Fails with each queued exception in turn, then answers."""

    def __init__(self, failures, hang: bool = False) -> None:
        self.failures = list(failures)
        self.hang = hang
        self.sent = 0
        self.closed = 0
        self.seen_status: list[dict] = []

    def fresh(self):
        return self, object()

    async def send(self, _req, stream=False):
        self.sent += 1
        state = panel_relay._relay_retries.get("rid")
        if state:
            self.seen_status.append(dict(state))
        if self.hang:
            await asyncio.sleep(60)
        if self.failures:
            raise self.failures.pop(0)
        return "response"

    async def aclose(self) -> None:
        self.closed += 1


class SharedRelayClientTests(unittest.TestCase):
    def test_pool_is_shared_and_survives_a_requests_aclose(self) -> None:
        async def run():
            panel_relay._relay_pool = None
            first = panel_relay._shared_relay_client()
            self.assertIs(first, panel_relay._shared_relay_client())
            await first.aclose()  # the relay does this when a request ends
            self.assertFalse(first._inner.is_closed)
            await first._inner.aclose()
            panel_relay._relay_pool = None

        asyncio.run(run())

    def test_a_new_event_loop_gets_its_own_pool(self) -> None:
        async def get():
            return panel_relay._shared_relay_client()

        panel_relay._relay_pool = None
        a = asyncio.run(get())
        b = asyncio.run(get())
        self.assertIsNot(a, b)
        panel_relay._relay_pool = None


class RelayConnectTests(unittest.TestCase):
    def setUp(self) -> None:
        for name, value in (("_RELAY_RETRY_DELAY_S", 0), ("_RELAY_CANCEL_POLL_S", 0.01),
                            ("RELAY_CONNECT_RETRIES", 10)):
            patcher = mock.patch.object(panel_relay, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        panel_relay._relay_retries.clear()
        panel_relay._relay_cancelled.clear()

    def connect(self, upstream, browser=None):
        return asyncio.run(panel_relay._relay_connect(
            upstream.fresh, browser or _Browser(), "rid", "opencode", "model"))

    def test_connect_timeouts_are_retried_and_reported(self) -> None:
        upstream = _Upstream([httpx.ConnectTimeout("")] * 10)
        self.assertEqual(self.connect(upstream)[1], "response")
        self.assertEqual(upstream.sent, 11)
        self.assertEqual([s["attempt"] for s in upstream.seen_status], list(range(1, 11)))
        self.assertEqual(upstream.seen_status[0],
                         {"attempt": 1, "max": 10, "provider": "opencode", "reason": "ConnectTimeout"})
        self.assertEqual(panel_relay._relay_retries, {})

    def test_gives_up_with_a_message_that_names_the_failure(self) -> None:
        upstream = _Upstream([httpx.ConnectTimeout("")] * 11)
        with self.assertRaises(httpx.ConnectTimeout) as caught:
            self.connect(upstream)
        self.assertEqual(upstream.sent, 11)
        self.assertEqual(upstream.closed, 11)
        self.assertEqual(panel_relay._connect_failure_message("opencode", caught.exception),
                         "Could not connect to opencode: ConnectTimeout after 11 attempts.")
        self.assertEqual(panel_relay._relay_retries, {})

    def test_a_request_that_may_have_arrived_is_retried_only_once(self) -> None:
        upstream = _Upstream([httpx.ReadTimeout("")] * 3)
        with self.assertRaises(httpx.ReadTimeout):
            self.connect(upstream)
        self.assertEqual(upstream.sent, 2)

    def test_connect_failures_do_not_use_up_the_one_resend(self) -> None:
        upstream = _Upstream([httpx.ConnectTimeout("")] * 3 + [httpx.ReadError("")])
        self.assertEqual(self.connect(upstream)[1], "response")
        self.assertEqual(upstream.sent, 5)
        self.assertEqual(upstream.seen_status[-1],
                         {"attempt": 1, "max": 1, "provider": "opencode", "reason": "ReadError"})

    def test_a_resend_leaves_the_connect_retries_alone(self) -> None:
        upstream = _Upstream([httpx.ReadError("")] + [httpx.ConnectError("")] * 10)
        self.assertEqual(self.connect(upstream)[1], "response")
        self.assertEqual(upstream.sent, 12)

    def test_the_second_failed_resend_reports_every_attempt(self) -> None:
        upstream = _Upstream([httpx.ConnectTimeout("")] * 3 + [httpx.ReadError("")] * 2)
        with self.assertRaises(httpx.ReadError) as caught:
            self.connect(upstream)
        self.assertEqual(panel_relay._connect_failure_message("opencode", caught.exception),
                         "Could not connect to opencode: ReadError after 5 attempts.")

    def test_stop_abandons_an_attempt_in_flight(self) -> None:
        upstream = _Upstream([], hang=True)

        async def go():
            task = asyncio.ensure_future(panel_relay._relay_connect(
                upstream.fresh, _Browser(), "rid", "opencode", "model"))
            await asyncio.sleep(0.03)
            panel_relay._relay_cancelled["rid"] = 0.0
            await asyncio.wait_for(task, 2)

        with self.assertRaises(panel_relay._RelayCancelled):
            asyncio.run(go())
        self.assertEqual((upstream.sent, upstream.closed), (1, 1))

    def test_a_client_that_left_is_not_retried_for(self) -> None:
        upstream = _Upstream([httpx.ConnectTimeout("")] * 5)
        with self.assertRaises(panel_relay._RelayCancelled):
            self.connect(upstream, _Browser(gone=True))
        self.assertEqual(upstream.sent, 1)

    def test_status_and_cancel_routes(self) -> None:
        self.assertEqual(call("GET", "/api/relay/status?id=none").json(), {"retrying": False})
        panel_relay._relay_retries["abc"] = {"attempt": 3, "max": 10, "provider": "opencode", "reason": "ConnectTimeout"}
        body = call("GET", "/api/relay/status?id=abc").json()
        self.assertEqual((body["retrying"], body["attempt"], body["max"]), (True, 3, 10))
        self.assertTrue(call("POST", "/api/relay/cancel?id=abc").json()["ok"])
        self.assertIn("abc", panel_relay._relay_cancelled)
        panel_relay._relay_retries.clear()


class ModelInfoTests(unittest.TestCase):
    CATALOG = {"data": [
        {"id": "deepseek/flash-0731", "context_length": 1000,
         "architecture": {"input_modalities": ["text"]},
         "supported_parameters": ["tools", "reasoning"]},
        {"id": "a/twin", "context_length": 1},
        {"id": "b/twin", "context_length": 2},
    ]}

    def info(self, *ids: str) -> dict:
        pins = [{"id": real_id} for real_id in ids]
        with mock.patch.dict(panel_catalogs._openrouter_cache, {"data": self.CATALOG}), \
                mock.patch.object(panel_model_info, "_read_pinned", lambda p: pins if p == "nim" else []):
            return call("GET", "/api/model-info").json()["models"]

    def test_vendor_spelled_differently_still_matches(self) -> None:
        self.assertEqual(self.info("deepseek-ai/flash-0731")["nim/deepseek-ai__flash-0731"],
                         {"context": 1000, "vision": False, "tools": True, "reasoning": True})

    def test_limit_the_provider_enforced_outranks_the_catalog(self) -> None:
        with mock.patch.object(panel_model_info, "_context_limit_for", lambda registered: 500):
            self.assertEqual(self.info("deepseek/flash-0731")["nim/deepseek__flash-0731"]["context"], 500)

    def test_model_no_catalog_lists_is_filled_by_hand(self) -> None:
        self.assertEqual(self.info("glm-4.5-flash")["nim/glm-4.5-flash"],
                         {"context": 131072, "vision": False, "tools": True, "reasoning": True})

    def test_unknown_or_ambiguous_names_are_left_out(self) -> None:
        self.assertEqual(self.info("x/nowhere", "c/twin"), {})


class QuantFileTests(unittest.TestCase):
    def test_shards_add_up_and_side_files_are_left_out(self) -> None:
        tree = [{"path": path, "size": size} for path, size in (
            ("BF16/M-BF16-00001-of-00002.gguf", 30), ("BF16/M-BF16-00002-of-00002.gguf", 20),
            ("M-Q4_K_M.gguf", 10), ("M-imatrix-Q4_K_M.gguf", 1), ("mmproj-M-f16.gguf", 2),
            ("MTP/mtp-M-Q4_K_M.gguf", 3), ("M.imatrix.gguf", 4), ("README.md", 5),
        )]
        self.assertEqual(server.local_hf._quant_files(tree), [
            {"name": "Q4_K_M", "bytes": 10, "memory": 10}, {"name": "BF16", "bytes": 50, "memory": 50},
        ])

    def test_the_on_disk_lookup_table_is_not_counted_as_memory(self) -> None:
        tree = [{"path": path, "size": size} for path, size in (
            ("Q/M-Q2_K-00001-of-00002.gguf", 12), ("Q/M-Q2_K-00002-of-00002.gguf", 11),
            ("engram/M-engram-IQ4_NL.gguf_file", 11),
        )]
        self.assertEqual(server.local_hf._quant_files(tree), [{"name": "Q2_K", "bytes": 23, "memory": 12}])

    def test_a_repeated_last_shard_is_the_lookup_table_without_an_engram_folder(self) -> None:
        tree = [{"path": path, "size": size} for path, size in (
            ("A/M-IQ2_XS-00001-of-00002.gguf", 13), ("A/M-IQ2_XS-00002-of-00002.gguf", 11),
            ("B/M-Q2_K-00001-of-00002.gguf", 16), ("B/M-Q2_K-00002-of-00002.gguf", 11),
            ("C/M-Q8_0-00001-of-00003.gguf", 40), ("C/M-Q8_0-00002-of-00003.gguf", 30),
            ("C/M-Q8_0-00003-of-00003.gguf", 7),
        )]
        got = {q["name"]: q for q in server.local_hf._quant_files(tree)}
        self.assertEqual(got["IQ2_XS"], {"name": "IQ2_XS", "bytes": 24, "memory": 13})
        self.assertEqual(got["Q2_K"]["memory"], 16)
        self.assertEqual(got["Q8_0"]["memory"], 77)  # distinct shards are real weights


if __name__ == "__main__":
    unittest.main(verbosity=2)
