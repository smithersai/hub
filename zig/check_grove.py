"""Exercise the built CLI, loopback API and an approved MCP agent on disposable Git repos."""
import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import tarfile
import tempfile
from threading import Barrier
import urllib.error
import urllib.request

BIN = Path(__file__).resolve().parents[1] / "zig-out/bin/grove"


def exercise(root):
    repo = root / "local project"
    repo.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GROVE_"))}
    owner = secrets.token_urlsafe(40)
    env.update(GROVE_HOME=str(root / "private"), GROVE_API_TOKEN=owner, GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull)

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
             "-C", repo, *args], env=env).decode().strip()

    def cli(*args, token=None, fail=False, stdin=""):
        process = subprocess.run([BIN, *args, "--repo", repo], capture_output=True, text=True,
                                 input=stdin, env=env if token is None else {**env, "GROVE_AGENT_TOKEN": token},
                                 timeout=60)
        if not process.stdout:
            raise AssertionError(process.stderr)
        result = json.loads(process.stdout)
        assert result["ok"] == (not fail) and process.returncode == int(fail), result.get("error")
        return result["error" if fail else "data"]

    git("init", "-q", "-b", "main")
    assert not cli("state")["head"]
    (repo / "README.md").write_text("# Example\n")
    src = repo / "src"
    src.mkdir()
    (src / "hello.txt").write_text("original\n")
    (src / "sample.bin").write_bytes(b"\x00\x12")
    (repo / "outside").symlink_to(root / "private")
    git("add", ".")
    git("commit", "-qm", "First")
    git("branch", "experiment")
    (repo / "README.md").write_text("# Example\nWelcome\n")
    git("commit", "-qam", "Welcome")
    before = git("show-ref")
    (src / "hello.txt").write_text("owner's uncommitted work\n")
    first = cli("state")
    assert first["branch"] == "main" and first["sync"] == "off" and first["readme"].startswith("# Example")
    entries = {x["name"]: x for x in first["entries"]}
    assert entries["src"]["message"] == "First" and entries["README.md"]["message"] == "Welcome"
    assert not first["runs"]
    assert cli("open", "--path", "../private", fail=True)
    assert cli("open", "--path", "outside")["kind"] == "link"
    assert cli("open", "--path", "src/sample.bin")["content"] is None
    cli("open", "--path", "")
    print("PASS offline Git tree, history, binary and symlink handling")
    invitation = cli("pair")["pairing"]
    agent = cli("connect", "--name", "Moss", "--code", invitation["code"], "--location", "local")["token"]
    assert cli("state", token=agent, fail=True) == "unauthenticated"
    assert cli("storage", token=agent, fail=True) == "unauthenticated"
    assert cli("approve", "--code", invitation["code"], token=agent, fail=True) == "forbidden"
    assert cli("connect", "--name", "Other", "--code", invitation["code"], fail=True)
    approved = cli("approve", "--code", invitation["code"])
    ident = approved["agents"][0]["id"]
    server = subprocess.Popen([BIN, "serve", "--repo", repo, "--port", "0"], stdout=subprocess.PIPE,
                              text=True, env=env)
    try:
        port = json.loads(server.stdout.readline())["port"]

        def request(action, bearer, **fields):
            req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/action",
                                         json.dumps(dict(action=action, **fields)).encode(),
                                         {"Authorization": "Bearer " + bearer, "Content-Type": "application/json"})
            try:
                response = urllib.request.urlopen(req, timeout=60)
            except urllib.error.HTTPError as err:
                response = err
            with response:
                obj = json.load(response)
                return response.status, obj

        def post(action, status=200, bearer=agent, **fields):
            actual, obj = request(action, bearer, **fields)
            assert actual == status, (actual, obj.get("error"))
            return obj.get("data")

        post("state", 401, bearer="wrong")
        post("state", 403, repo="/")
        post("storage", 401, bearer="wrong")
        post("storage", 403, repo="/")
        summary = post("storage")
        assert summary == first["storage"] == cli("storage", token=agent)
        assert summary["status"] == "ready" and summary["views"] == 2
        # The target of the symlink is a private directory. Only the link
        # text itself counts, even after that directory starts filling up.
        shared = len(os.fsencode(root / "private")) + len(b"original\n") + 2
        assert summary["shared_bytes"] == summary["saved_bytes"] == shared
        assert summary["used_bytes"] == shared + len(b"# Example\n# Example\nWelcome\n")
        post("pair", 403)
        post("run", 403, command="false")
        assert post("poll", version=approved["version"]) is None
        assert post("branch", branch="experiment")["branch"] == "experiment"
        post("tab", 409, tab="issues", expected_version=approved["version"])
        assert post("open", path="src")["entries"][0]["message"] == "First"
        selected = post("open", path="src/hello.txt")
        assert selected["content"] == "original\n"
        assert post("dialog", dialog="edit")["body"] == selected["content"]
        post("draft", title="", body="proposed\n")
        assert post("edit", head=selected["head"], path=selected["path"], body="proposed\n")["edited"]
        assert cli("state")["content"] == "proposed\n"
        assert "+proposed" in post("tab", tab="changes")["diff"]
        assert cli("export")["changes"][0]["original"] == "original\n"
        assert post("branch", branch="main")["branch"] == "main"
        assert not cli("export")["changes"]
        post("branch", branch="experiment")
        post("open", path="src/hello.txt")
        assert post("discard", path="src/hello.txt")["content"] == "original\n"
        assert (src / "hello.txt").read_text() == "owner's uncommitted work\n"
        assert git("show-ref") == before and git("branch", "--show-current") == "main"
        print("PASS approval, pinned scope, stale writes, private edit, diff, export, discard")
        post("tab", tab="issues")
        post("issue", title="Review", body="Ready")
        post("select", selected=1)
        post("comment", selected=1, body="From the agent")
        owner_view = cli("api", stdin=json.dumps({"action": "comment", "selected": 1, "body": "From the owner"}))
        comments = owner_view["issues"][0]["comments"]
        assert [m["author"] for m in comments] == ["Agent: Moss", "You"]
        assert post("toggle", selected=1)["issues"][0]["open"] is False
        post("search", query="Review")
        assert post("scroll", scroll=12)["query"] == "Review"
        assert cli("state")["scroll"] == 12
        calls = [
            ("initialize", {}), ("tools/list", {}),
            ("tools/call", {"name": "grove_action", "arguments": {"action": "storage"}}),
            ("tools/call", {"name": "grove_action", "arguments": {"action": "dialog", "dialog": "storage"}}),
            ("tools/call", {"name": "grove_action", "arguments": {"action": "dialog", "dialog": ""}}),
            ("tools/call", {"name": "grove_action", "arguments": {"action": "chat", "body": "hello"}}),
        ]
        with subprocess.Popen([BIN, "mcp", "--repo", repo], env={**env, "GROVE_AGENT_TOKEN": agent},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as mcp:
            data = "".join(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n"
                           for i, (method, params) in enumerate(calls))
            output, _ = mcp.communicate(data, timeout=20)
            replies = [json.loads(line)["result"] for line in output.splitlines()]
            assert len(replies) == len(calls) and all(not r["isError"] for r in replies[2:])
            meter = json.loads(replies[2]["content"][0]["text"])["data"]
            dialog = json.loads(replies[3]["content"][0]["text"])["data"]
            assert dialog["dialog"] == "storage" and meter == dialog["storage"] == post("storage")
            assert set(meter).isdisjoint({"branch", "path", "repo", "head", "body", "token"})
        assert post("state", bearer=owner)["chat"][0]["body"] == "hello"
        # All four requests are based on the same version. Even an owner
        # racing an agent must refresh before overwriting a newer draft.
        draft = post("draft", title="before", body="keep me")
        barrier = Barrier(4, timeout=10)

        def write(index):
            barrier.wait()
            return request("draft", owner if index % 2 else agent, title="race",
                           body=f"writer {index}", expected_version=draft["version"])

        with ThreadPoolExecutor(max_workers=4) as workers:
            results = list(workers.map(write, range(4)))
        codes = [status for status, _ in results]
        assert sorted(codes) == [200, 409, 409, 409], codes
        assert all(obj["error"] == "stale_version" for status, obj in results if status == 409)
        winning_body = f"writer {codes.index(200)}"
        current = cli("state")
        assert current["body"] == winning_body and current["version"] == draft["version"] + 1
        # Failure comes after navigation changed the draft inside the transaction.
        assert cli("open", "--path", "missing.txt", fail=True) == "object_not_found"
        after = cli("state")
        assert after["body"] == winning_body and after["version"] == current["version"]
        print("PASS simultaneous writers, stale responses and rollback of failed navigation")
        cli("revoke", "--id", ident)
        post("state", 401)
        post("storage", 401)
        print("PASS real CLI, MCP and HTTP clients share issues and chat. Revocation enforced")
        if os.environ.get("GROVE_TEST_DOCKER") == "1":
            run = cli("run", "--command", "cat src/hello.txt && echo changed > output")
            job = post("state", bearer=owner)["runs"][0]
            assert job["id"] == run["id"] and job["status"] == "passed" and job["log"] == "original\n", job
            bundle = base64.b64decode(cli("run_changes", "--id", str(run["id"]))["archive"], validate=True)
            with tarfile.open(mode="r:", fileobj=io.BytesIO(bundle)) as tar:
                assert tar.extractfile("./output").read() == b"changed\n"
            assert not (repo / "output").exists()
            post("run", bearer=owner, command="echo failure && exit 9")
            runs = cli("state")["runs"]
            assert len(runs) == 2 and runs[0]["status"] == "failed" and runs[0]["exit_code"] == 9
            print("PASS explicit CLI and API sandbox runs, logs, failures and archive")
        # Lose the HTTP process after acknowledgement. The CLI opens a fresh DB connection.
        acknowledged = post("comment", bearer=owner, selected=1, body="durable")
        server.kill()
        server.wait(timeout=10)
        restored = cli("state")
        assert restored["version"] == acknowledged["version"]
        assert restored["issues"][0]["comments"] == acknowledged["issues"][0]["comments"]
        assert [m["body"] for m in restored["issues"][0]["comments"]].count("durable") == 1
        assert cli("state", token=agent, fail=True) == "unauthenticated"
        print("PASS acknowledged comment and revocation survive abrupt listener exit")
    finally:
        server.terminate()
        server.wait(timeout=10)

    # Capture the exact sandbox input even when Docker is unavailable. Never execute
    # the command or extract the tar onto the host.
    captured = root / "input.tar"
    docker = root / "docker"
    docker.write_text('#!/bin/sh\nset -eu\n[ "$1" = run ]\ncat >"$CAPTURE"\n'
                      "printf '000 00000000\\n'\n" 'cat "$CAPTURE"\n')
    docker.chmod(0o755)
    env.update(PATH=str(root) + os.pathsep + env["PATH"], CAPTURE=str(captured))
    attrs = b"src/sample.bin export-ignore\nversion export-subst\n"
    (repo / ".gitattributes").write_bytes(attrs)
    version = b"object $Format:%H$\n"
    (repo / "version").write_bytes(version)
    script = src / "test executable"
    script.write_bytes(b"#!/bin/sh\nexit 1\n")
    script.chmod(0o755)
    payload = bytes(range(256)) * 513
    (src / "multi\tblock").write_bytes(payload)
    git("add", ".gitattributes", "version", "src/test executable", "src/multi\tblock")
    git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), "module")
    git("commit", "-qm", "Archive attributes")
    (repo / ".git/info/attributes").write_text("README.md export-ignore\n")
    (repo / "version").write_text("uncommitted")
    cli("run", "--branch", "main", "--command", "false")
    job = cli("state")["runs"][0]
    assert job["status"] == "passed" and job["head"] == git("rev-parse", "HEAD"), job
    with tarfile.open(captured, "r:") as tar:
        assert tar.extractfile("version").read() == version
        assert tar.extractfile(".gitattributes").read() == attrs
        assert tar.extractfile("README.md").read() == b"# Example\nWelcome\n"
        assert tar.extractfile("src/sample.bin").read() == b"\x00\x12"
        assert tar.extractfile("src/hello.txt").read() == b"original\n"
        assert tar.extractfile("src/multi\tblock").read() == payload
        assert tar.getmember("module").isdir()
        assert tar.getmember("src/test executable").mode & 0o111 == 0o111
        assert tar.getmember("version").mode & 0o111 == 0
        link = tar.getmember("outside")
        assert link.issym() and link.linkname == str(root / "private")
    captured.unlink()
    with (repo / "large").open("wb") as f:
        f.truncate(32 << 20)
    git("add", "large")
    git("commit", "-qm", "Too large once packaged")
    cli("run", "--branch", "main", "--command", "false")
    job = cli("state")["runs"][0]
    assert job["status"] == "error" and "32 MiB" in job["log"] and not captured.exists(), job
    print("PASS sandbox input preserves committed blobs, modes and symlinks and rejects oversized archives")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="grove-check-") as scratch:
        exercise(Path(scratch).resolve())

