"""Offline Windows worker fixture, run in check-worker-settings.mjs's disposable repository."""
import http.client
import http.server
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ready")


def check_service():
    # Hold a server for a foreground check, then leave a short-lived child.
    child = subprocess.Popen(
        [sys.executable, "-I", "-B", "-S", __file__, "serve"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    port = int(child.stdout.readline())
    child.stdout.close()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", "/")
    assert conn.getresponse().read() == b"ready"
    conn.close()
    assert child.poll() is None


step = sys.argv[1]
root = Path.cwd()
assert root.joinpath("mxc-worker.py").samefile(__file__)
assert sys.version_info >= (3, 13), "requires Python 3.13+"
assert os.environ.get("SWARM_TEST_SENTINEL") == "keep"
assert os.environ.get("CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY") or "sandbox." in tempfile.gettempdir().lower(), (
    "No package temp; dedicated user: " + str("codexsandbox" in subprocess.check_output(
        ["whoami.exe"], text=True, creationflags=subprocess.CREATE_NO_WINDOW).lower())
)
if step == "serve":
    with http.server.HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.timeout = 6
        print(server.server_port, flush=True)
        server.handle_request()
        time.sleep(2)
        (root / ".evidence" / "survived.txt").write_text("detached")
    sys.exit()

try:
    (root / "outside-lease.txt").write_text("must not write")
except PermissionError:
    pass
else:
    raise AssertionError("worker wrote outside its lease")
if step == "review":
    print("MXC_READ_ONLY_OK")
    sys.exit()

assert step in ("fork", "wake", "resume")
out = root / ".evidence" / (step + ".txt")
with tempfile.TemporaryDirectory(dir=out.parent) as private:
    file = Path(private) / "result"
    file.write_text(step, encoding="utf-8")
    file.replace(out)
if step == "fork":
    check_service()
print("MXC_PROBE_OK")
