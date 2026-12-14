#!/usr/bin/env python3
"""The panel's access rules. Run inside the backend venv:

    .venv/bin/python -m unittest tests.test_guard -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "panel" / "backend"))
import auth_guard  # noqa: E402

GUARD = auth_guard.Guard(None, ["http://127.0.0.1:8484", "http://nas.example.org:8484"],
                         ["proxy.example.com"])


def refused(path, method="GET", client="127.0.0.1", host="127.0.0.1:9010", **headers):
    scope = {"path": path, "method": method, "client": (client, 1)}
    headers = {k.replace("_", "-"): v for k, v in headers.items()}
    return GUARD._refuse(scope, {"host": host, **headers}) is not None


class GuardTests(unittest.TestCase):
    def test_local_tools_may_run_commands(self):
        for path in ("/api/remote/exec", "/api/remote/write"):
            self.assertFalse(refused(path, "POST"))
        self.assertFalse(refused("/api/remote/read", host="localhost:9010"))

    def test_other_websites_may_not(self):
        self.assertTrue(refused("/api/remote/exec", "POST", origin="https://evil.example"))
        self.assertTrue(refused("/api/chat-devices", "POST", origin="https://evil.example"))

    def test_dns_rebinding_is_refused(self):
        rebound = "rebind.evil.example:9010"
        self.assertTrue(refused("/api/remote/read", host=rebound))
        self.assertTrue(refused("/api/remote/devices", host=rebound))
        self.assertTrue(refused("/api/x", "POST", host=rebound, origin=f"http://{rebound}"))

    def test_network_and_proxied_requests_are_not_local(self):
        self.assertTrue(refused("/api/remote/exec", "POST", client="192.168.1.5"))
        self.assertTrue(refused("/api/remote/exec", "POST", client="127.0.0.2"))
        self.assertTrue(refused("/api/remote/exec", "POST", x_forwarded_for="10.0.0.9"))
        self.assertTrue(refused("/api/remote/exec", "POST", host="192.168.1.2:9010"))
        self.assertTrue(refused("/api/secrets/openai", "POST", x_forwarded_for="10.0.0.9"))

    def test_trusted_addresses_may_change_keys_but_not_run_commands(self):
        guard = auth_guard.Guard(None, [], [], ["100.64.0.5"])

        def check(path, method="POST", client="100.64.0.5", **h):
            scope = {"path": path, "method": method, "client": (client, 1)}
            return guard._refuse(scope, {"host": "100.64.0.9:9010", **h}) is not None

        self.assertFalse(check("/api/secrets/opencode"))
        self.assertTrue(check("/api/secrets/opencode", client="100.64.0.6"))
        self.assertTrue(check("/api/secrets/opencode", **{"x-forwarded-for": "10.0.0.9"}))
        self.assertTrue(check("/api/remote/exec"))
        self.assertTrue(refused("/api/secrets/opencode", "POST", client="100.64.0.5"))

    def test_only_local_tools_may_restart_the_panel(self):
        self.assertFalse(refused("/api/panel/restart", "POST"))  # deploy.sh: curl on this machine
        self.assertTrue(refused("/api/panel/restart", "POST", client="192.168.1.5", host="192.168.1.2:9010"))
        self.assertTrue(refused("/api/panel/restart", "POST", origin="http://127.0.0.1:8484"))

    def test_only_llama_server_may_use_the_paid_relay(self):
        # the router connects from loopback, whatever Host the browser used
        self.assertFalse(refused("/v1/chat/completions", "POST"))
        self.assertFalse(refused("/v1/chat/completions", "POST", host="192.168.1.2:9010"))
        self.assertFalse(refused("/v1/chat/completions", "POST", client="::1", host="[::1]:9010"))
        # anyone else on the network may not spend the API keys
        for client in ("192.168.1.5", "100.64.0.5", "127.0.0.2"):
            self.assertTrue(refused("/v1/chat/completions", "POST", client=client,
                                    host="192.168.1.2:9010"), client)

    def test_normal_hosts_are_answered(self):
        for host in ("192.168.1.2:9010", "[::1]:9010", "myserver:9010", "box.local",
                     "box.tail1234.ts.net:8444", "nas.example.org:9010", "proxy.example.com"):
            self.assertFalse(refused("/api/health", host=host), host)

    def test_the_panel_ui_may_write(self):
        self.assertFalse(refused("/api/chat-devices", "POST", origin="http://127.0.0.1:8484"))
        self.assertFalse(refused("/api/chat-devices", "POST", host="192.168.1.2:9010",
                                 client="192.168.1.5", origin="http://192.168.1.2:9010"))


class TokenTests(unittest.TestCase):
    guard = auth_guard.Guard(None, ["http://192.168.1.2:8080"], [], token="s3cret-token")

    def check(self, path, method="GET", client="192.168.1.5", host="192.168.1.2:9010", query=b"", **h):
        scope = {"path": path, "method": method, "client": (client, 1), "query_string": query}
        h = {k.replace("_", "-"): v for k, v in h.items()}
        return self.guard._refuse(scope, {"host": host, **h})

    def test_network_requests_need_the_token(self):
        for path, method in (("/api/store/snapshot", "GET"), ("/api/files/pending", "GET"),
                             ("/api/remote/list", "GET"), ("/api/rag/collections/x/documents", "POST"),
                             ("/api/sd-server/control", "POST"), ("/api/anything", "GET")):
            self.assertIn("token", self.check(path, method) or "", path)
        self.assertIn("token", self.check("/api/store/snapshot", authorization="Bearer wrong") or "")
        self.assertIn("token", self.check("/api/store/snapshot", authorization="Basic s3cret-token") or "")

    def test_the_right_token_is_accepted(self):
        self.assertIsNone(self.check("/api/store/snapshot", authorization="Bearer s3cret-token"))
        self.assertIsNone(self.check("/api/store/mutations", "POST", authorization="bearer s3cret-token",
                                     origin="http://192.168.1.2:8080"))

    def test_token_does_not_unlock_local_only_endpoints(self):
        self.assertIsNotNone(self.check("/api/remote/exec", "POST", authorization="Bearer s3cret-token"))
        self.assertIsNotNone(self.check("/api/secrets/openai", "POST", authorization="Bearer s3cret-token"))

    def test_query_token_only_for_the_event_stream(self):
        self.assertIsNone(self.check("/api/store/events", query=b"x=1&token=s3cret-token"))
        self.assertIn("token", self.check("/api/store/snapshot", query=b"token=s3cret-token") or "")
        self.assertIn("token", self.check("/api/store/events", query=b"token=nope") or "")

    def test_local_health_and_preflight_need_no_token(self):
        self.assertIsNone(self.check("/api/store/snapshot", client="127.0.0.1", host="127.0.0.1:9010"))
        self.assertIsNone(self.check("/api/health"))
        self.assertIsNone(self.check("/api/store/mutations", "OPTIONS", origin="http://192.168.1.2:8080"))

    def test_a_proxy_on_this_machine_is_not_local(self):
        # tailscale serve connects from 127.0.0.1 but keeps the public Host
        self.assertIn("token", self.check("/api/store/snapshot", client="127.0.0.1",
                                          host="box.tail1234.ts.net:8444") or "")
        self.assertIn("token", self.check("/api/store/snapshot", client="127.0.0.1", host="127.0.0.1:9010",
                                          x_forwarded_for="10.0.0.9") or "")

    def test_token_file_is_created_private_and_reused(self):
        import os
        import stat
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sub" / "panel-token"
            first = auth_guard.load_token("", path)
            self.assertGreaterEqual(len(first), 32)
            self.assertEqual(auth_guard.load_token("", path), first)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(auth_guard.load_token(" given ", path), "given")


if __name__ == "__main__":
    unittest.main()
