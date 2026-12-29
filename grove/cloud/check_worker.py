"""Exercise cf dev, the Zig server and a disposable job using only local fixtures."""

import base64
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import tarfile
import tempfile
import time
from urllib import error, request

ROOT = Path(__file__).resolve().parent


def fixture():
    buf = io.BytesIO()
    with tarfile.open(mode="w", fileobj=buf) as tar:
        info = tarfile.TarInfo("input")
        info.size = 2
        tar.addfile(info, io.BytesIO(b"OK"))
    return dict(command="cat input && cp input output",
                archive=base64.b64encode(buf.getvalue()).decode())


def exercise(server, url, token):
    def query(path, job=None, authorized=False):
        data = None if job is None else json.dumps(job).encode()
        headers = {"Content-Type": "application/json"}
        if authorized:
            headers["Authorization"] = "Bearer " + token
        req = request.Request(url + "/v1/" + path, data=data, headers=headers)
        try:
            response = request.urlopen(req, timeout=45)
        except error.HTTPError as exc:
            response = exc
        with response:
            return response.status, json.load(response)

    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        if server.poll() is not None:
            raise RuntimeError("cf dev exited during startup")
        time.sleep(0.5)
        try:
            status, body = query("sandbox", {})
        except error.URLError:
            continue
        if status != 401 or body.get("error") != "unauthenticated":
            raise RuntimeError(f"Unexpected sandbox authentication response ({status})")
        break
    else:
        raise TimeoutError("cf dev did not respond within two minutes")

    status, body = query("fs")
    if status != 200 or body.get("protocol") != 1:
        raise RuntimeError(f"Hub protocol negotiation failed ({status})")
    status, body = query("sandbox", fixture(), True)
    if status != 200 or body.get("exit_code") != 0 or body.get("log") != "OK":
        raise RuntimeError(f"Sandbox fixture failed ({status})")
    result = io.BytesIO(base64.b64decode(body["archive"], validate=True))
    with tarfile.open(mode="r", fileobj=result) as tar:
        output = tar.getmember("./output")
        if not output.isfile() or output.size != 2 or tar.extractfile(output).read() != b"OK":
            raise RuntimeError("Unexpected sandbox archive")
    print("Local Worker, Hub protocol, job authorization, execution and archive passed")


def check(project):
    # Do not load a developer's .dev.vars or copy unrelated Docker context.
    for name in ("package.json", "vite.config.ts", "cloudflare.config.ts", "worker.ts",
                 "sandbox.ts", "Containerfile", "Sandboxfile"):
        shutil.copy2(ROOT / name, project / name)
    (project / "image").mkdir()
    shutil.copy2(ROOT / "image/smithers-hub", project / "image")
    (project / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
    token = secrets.token_hex(32)
    (project / ".dev.vars").write_text(
        f"GROVE_DISPOSABLE_PREVIEW=true\nGROVE_SANDBOX_TOKEN={token}\n"
        f"SMITHERS_HUB_AUTH_SECRET={secrets.token_hex(32)}\n"
    )
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server = subprocess.Popen(
        ["node_modules/.bin/cf", "dev", "--", "--host", "127.0.0.1",
         "--port", str(port), "--strictPort"],
        cwd=project, start_new_session=True,
        env={**os.environ, "CF_TELEMETRY_DISABLED": "1"},
    )
    try:
        exercise(server, f"http://127.0.0.1:{port}", token)
    finally:
        for stop in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(server.pid, stop)
                server.wait(timeout=8)
                break
            except ProcessLookupError:
                server.wait()
                break
            except subprocess.TimeoutExpired:
                continue


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="grove-worker-") as workspace:
        check(Path(workspace))
