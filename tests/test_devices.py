import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent

try:
    import httpx
except ImportError:
    raise unittest.SkipTest("httpx is missing; run this file with panel/backend/.venv/bin/python")

os.environ.setdefault("MCP_SECRETS_DIR", tempfile.mkdtemp())
sys.path.insert(0, str(ROOT / "panel/backend"))
import panel_remote  # noqa: E402
import panel_store  # noqa: E402
import server  # noqa: E402


class RemoteDeviceTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        patcher = mock.patch.object(panel_remote, "REMOTE_DEVICES_FILE", Path(self.dir.name) / "d.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.dir.cleanup)
        panel_store._sync_write_json(panel_remote.REMOTE_DEVICES_FILE, {"host": {"local": True, "roots": ["/srv"]}})

    def call(self, method, path, body=None):
        async def run():
            transport = httpx.ASGITransport(app=server.app)

            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:9011") as client:
                return await client.request(method, path, json=body)

        return asyncio.run(run())

    def test_add_then_remove(self):
        failed = {"code": 255, "stdout": "", "stderr": "Permission denied"}

        with mock.patch.object(panel_remote, "_remote_run", return_value=failed):
            reply = self.call("POST", "/api/remote/devices", {"name": "laptop", "roots": ["/home/me/"]})

        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertFalse(reply.json()["reachable"])
        self.assertEqual(panel_remote._remote_devices()["laptop"], {"ssh": "laptop", "roots": ["/home/me"]})
        self.assertEqual(self.call("DELETE", "/api/remote/devices/laptop").status_code, 200)
        self.assertNotIn("laptop", panel_remote._remote_devices())

    def test_refuses_ssh_options_the_whole_disk_and_the_server_itself(self):
        for body in (
            {"name": "x", "ssh": "-oProxyCommand=id", "roots": ["/home/me"]},
            {"name": "x", "ssh": "me@-oProxyCommand=id", "roots": ["/home/me"]},
            {"name": "-x", "roots": ["/home/me"]},
            {"name": "x", "roots": ["/"]},
            {"name": "x", "roots": ["//"]},
            {"name": "x", "roots": ["relative"]},
            {"name": "x", "roots": []},
            {"name": "host", "roots": ["/home/me"]},
        ):
            self.assertEqual(self.call("POST", "/api/remote/devices", body).status_code, 400, body)

        self.assertEqual(self.call("DELETE", "/api/remote/devices/host").status_code, 400)
        self.assertEqual(list(panel_remote._remote_devices()), ["host"])


if __name__ == "__main__":
    unittest.main()
