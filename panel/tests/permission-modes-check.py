#!/usr/bin/env python3
"""
Permission-mode behaviour check - real endpoints, real MCP server, real files.

Three questions this answers, in order of what can actually break:

  A. Does the panel backend validate and persist the mode? (HTTP surface)
  B. Does the files MCP server enforce it? (the thing that touches disk)
  C. Does a staged write really refuse to land until it is confirmed?

Why the files server and not the web UI's gate: the gate decides whether a
tool *call* is offered to the user, but the only component that can write to
disk is this MCP server, and it reads the very same mode file. Testing it here
tests the enforcement point rather than a promise about it.

Run:  python3 panel/tests/permission-modes-check.py
Needs: panel backend on :9011 (or PANEL_URL), the files server venv.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

PANEL_URL = os.environ.get("PANEL_URL", "http://127.0.0.1:9010")

# Derived from $HOME (overridable by env), not absolute: this file ships in the package and the build refuses files naming a developer's directory.
HOME = Path.home()
_SECRETS = Path(os.environ.get("PANEL_SECRETS_DIR", HOME / ".config" / "mcp-secrets"))
MCP_TREE = Path(os.environ.get("PANEL_MCP_TREE", HOME / "Documents" / "GitHub" / "llama.cpp" / "MCP"))

MODE_FILE = Path(os.environ.get("PANEL_MODE_FILE", _SECRETS / "panel-permission-mode.json"))
ACTIVE_MODE_FILE = Path(
    os.environ.get("PANEL_ACTIVE_MODE_FILE", _SECRETS / "panel-active-permission-mode.json")
)
FILES_SERVER_PY = Path(os.environ.get("PANEL_FILES_PY", MCP_TREE / "imagegen" / ".venv" / "bin" / "python"))
FILES_SERVER = Path(os.environ.get("PANEL_FILES_SERVER", MCP_TREE / "files" / "server.py"))
ALLOWED_ROOT = Path(os.environ.get("PANEL_ALLOWED_ROOT", HOME / "Documents" / "GitHub"))

failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{' - ' + detail if detail else ''}")
    if not ok:
        failures += 1


# -- A. panel backend --------------------------------------------------------
def http(method, path, body=None):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(PANEL_URL + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def section_a(original):
    print("\n-- A. panel backend /api/permission-mode --")
    status, raw = http("GET", "/api/permission-mode")
    check("GET answers 200", status == 200, f"HTTP {status}")
    body = json.loads(raw or b"{}")
    check("GET body has a mode key", "mode" in body, str(body)[:80])
    check(
        "GET value is a known mode or null",
        body.get("mode") in (None, "manual", "accept-edits", "auto"),
        repr(body.get("mode")),
    )

    for mode in ("manual", "accept-edits", "auto"):
        status, raw = http("POST", "/api/permission-mode", {"mode": mode})
        on_disk = MODE_FILE.exists() and json.loads(MODE_FILE.read_text()).get("mode") == mode
        check(f"POST {mode!r} accepted and persisted", status == 200 and on_disk, f"HTTP {status}, disk={on_disk}")

    status, raw = http("POST", "/api/permission-mode", {"mode": "plan"})
    check("removed 'plan' mode is rejected with 400", status == 400, f"HTTP {status}")

    before = MODE_FILE.read_text() if MODE_FILE.exists() else None
    status, raw = http("POST", "/api/permission-mode", {"mode": "yolo"})
    after = MODE_FILE.read_text() if MODE_FILE.exists() else None
    check("unknown mode rejected with 400", status == 400, f"HTTP {status} {raw[:60]!r}")
    check("rejected write left the file untouched", before == after)

    status, raw = http("POST", "/api/permission-mode", b"not json")
    check("malformed body rejected with 400", status == 400, f"HTTP {status}")

    if original is not None:
        http("POST", "/api/permission-mode", {"mode": original})


# -- minimal MCP stdio client ------------------------------------------------
class McpServer:
    """Just enough JSON-RPC over stdio to call one tool and read its answer."""

    def __init__(self):
        self.proc = subprocess.Popen(
            [str(FILES_SERVER_PY), str(FILES_SERVER)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        self.next_id = 0
        self._send({"jsonrpc": "2.0", "id": self._id(), "method": "initialize",
                    "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                               "clientInfo": {"name": "permission-check", "version": "1"}}})
        self._await(self.next_id)
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})

    def _id(self):
        self.next_id += 1
        return self.next_id

    def _send(self, payload):
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()

    def _await(self, want_id):
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("files server closed the stream")
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("id") == want_id:
                return msg

    def call(self, tool, args):
        call_id = self._id()
        self._send({"jsonrpc": "2.0", "id": call_id, "method": "tools/call",
                    "params": {"name": tool, "arguments": args}})
        msg = self._await(call_id)
        if "error" in msg:
            raise RuntimeError(msg["error"])
        return "".join(part.get("text", "") for part in msg["result"].get("content", []))

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def write_mode(mode):
    """Writes the mode the files server will actually see.

    It reads the ACTIVE file first (the chat on screen, mirrored by the panel)
    and falls back to the global preference. Tests write both so a stale active
    file from real usage cannot decide the result."""
    MODE_FILE.parent.mkdir(parents=True, exist_ok=True)
    MODE_FILE.write_text(json.dumps({"mode": mode}) + "\n")
    ACTIVE_MODE_FILE.write_text(json.dumps({"mode": mode}) + "\n")


# -- B. files server enforcement ---------------------------------------------
def section_b():
    print("\n-- B. files MCP server enforcement (real writes) --")
    tmpdir = Path(tempfile.mkdtemp(prefix="perm-check-", dir=ALLOWED_ROOT))

    try:
        # auto: must land on disk immediately
        target = tmpdir / "auto.txt"
        write_mode("auto")
        srv = McpServer()
        try:
            out = srv.call("write_file_whole", {"path": str(target), "content": "auto-ok"})
        finally:
            srv.close()
        check("mode=auto writes straight through", target.exists() and target.read_text() == "auto-ok", out[:70])

        # every other mode must stage, leaving nothing at the target
        for mode in ("manual", "accept-edits", "plan", "garbage-value"):
            target = tmpdir / f"{mode.split('-')[0]}.txt"
            write_mode(mode)
            srv = McpServer()
            try:
                out = srv.call("write_file_whole", {"path": str(target), "content": "should-stage"})
            finally:
                srv.close()
            staged = "STAGED" in out.upper()
            check(f"mode={mode!r} stages and does not write", staged and not target.exists(),
                  f"staged={staged}, file_exists={target.exists()}")

        # a missing mode file must fall back to the secure default (gate on)
        target = tmpdir / "missing.txt"
        MODE_FILE.unlink(missing_ok=True)
        ACTIVE_MODE_FILE.unlink(missing_ok=True)
        srv = McpServer()
        try:
            out = srv.call("write_file_whole", {"path": str(target), "content": "no-file"})
        finally:
            srv.close()
        check("missing mode file defaults to gated", "STAGED" in out.upper() and not target.exists(),
              out[:70])
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def section_b2():
    """Per-chat mode (the ACTIVE file) must outrank the global preference - that
    is what makes per-chat permission modes mean anything for writes."""
    print("\n-- B2. active-chat mode beats the global preference --")
    tmpdir = Path(tempfile.mkdtemp(prefix="perm-prec-", dir=ALLOWED_ROOT))
    try:
        # active=auto, global=manual -> gate must be OFF
        MODE_FILE.write_text(json.dumps({"mode": "manual"}) + "\n")
        ACTIVE_MODE_FILE.write_text(json.dumps({"mode": "auto"}) + "\n")
        t1 = tmpdir / "active-wins.txt"
        srv = McpServer()
        try:
            srv.call("write_file_whole", {"path": str(t1), "content": "active-auto"})
        finally:
            srv.close()
        check("active=auto, global=manual -> writes directly", t1.exists() and t1.read_text() == "active-auto",
              t1.read_text() if t1.exists() else "missing")

        # active=plan, global=auto -> gate must be ON
        MODE_FILE.write_text(json.dumps({"mode": "auto"}) + "\n")
        ACTIVE_MODE_FILE.write_text(json.dumps({"mode": "plan"}) + "\n")
        t2 = tmpdir / "global-would-allow.txt"
        srv = McpServer()
        try:
            out = srv.call("write_file_whole", {"path": str(t2), "content": "active-plan"})
        finally:
            srv.close()
        check("active=plan, global=auto -> stays staged", "STAGED" in out.upper() and not t2.exists(),
              out[:60])
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


# -- C. the human-approval flow itself ---------------------------------------
def section_c():
    print("\n-- C. staged write lands only after confirm_write --")
    tmpdir = Path(tempfile.mkdtemp(prefix="perm-confirm-", dir=ALLOWED_ROOT))
    try:
        target = tmpdir / "confirmed.txt"
        write_mode("manual")
        srv = McpServer()
        try:
            out = srv.call("write_file_whole", {"path": str(target), "content": "needs-human"})
            handle = None
            for token in out.replace(",", " ").replace("'", " ").split():
                if len(token) == 32 and all(c in "0123456789abcdef" for c in token):
                    handle = token
                    break
            check("staged write returns a handle", handle is not None, out[:80])
            check("nothing on disk before confirm", not target.exists())

            if handle:
                srv.call("confirm_write", {"handle": handle})
                check("confirm_write lands the file", target.exists() and target.read_text() == "needs-human",
                      target.read_text() if target.exists() else "missing")
        finally:
            srv.close()
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    original = None
    if MODE_FILE.exists():
        try:
            original = json.loads(MODE_FILE.read_text()).get("mode")
        except Exception:
            original = None

    print(f"panel: {PANEL_URL}\nmode file: {MODE_FILE}\noriginal mode: {original!r}")
    try:
        section_a(original)
        # B and C drive the separate files MCP server (not in this package) and write under ALLOWED_ROOT; skip them, with a reason, without that setup.
        missing = [str(p) for p in (FILES_SERVER_PY, FILES_SERVER, ALLOWED_ROOT) if not p.exists()]
        if missing:
            print("\n  SKIP  sections B and C: not found: " + ", ".join(missing)
                  + "\n        (set PANEL_MCP_TREE, PANEL_FILES_PY, PANEL_FILES_SERVER or PANEL_ALLOWED_ROOT)")
        else:
            section_b()
            section_b2()
            section_c()
    finally:
        if original:
            write_mode(original)

    print(f"\n{'ALL CHECKS PASSED' if failures == 0 else f'{failures} CHECK(S) FAILED'}\n")
    sys.exit(0 if failures == 0 else 1)
