"""Compare the desktop C ABI with the CLI and apply its patches using stock Git."""

import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def check_git_budget(repo, client, env, sizes):
    """Count processes on the real desktop path without putting a timer on CI."""
    trace = client.parent / "git-calls"
    trees = client.parent / "full-trees"
    proxy = client.parent / "git"
    git = shutil.which("git", path=env["PATH"])
    assert git
    proxy.write_text(f"""#!/bin/sh
printf x >> {shlex.quote(str(trace))}
case " $* " in
    *" ls-tree -r -l "*) printf x >> {shlex.quote(str(trees))} ;;
esac
exec {shlex.quote(git)} "$@"
""")
    proxy.chmod(0o700)
    counted = {**env, "PATH": str(client.parent) + os.pathsep + env["PATH"]}

    def run(*actions):
        trace.write_bytes(b"")
        data = "".join(json.dumps(dict(repo=str(repo), **a)) + "\n" for a in actions)
        raw = subprocess.check_output([client], input=data.encode(), cwd=repo, env=counted, timeout=60)
        replies = [json.loads(line) for line in raw.splitlines()]
        assert len(replies) == len(actions)
        return replies, trace.stat().st_size

    # Initialize the private DB outside the measured calls. The positive
    # control below ensures a bypassed counter cannot silently pass.
    replies, calls = run(dict(action="state"))
    assert replies[0]["ok"] and calls > 0
    before = replies[0]["data"]["storage"]
    assert trees.read_bytes() == b"x" and before["views"] == 1 and before["saved_bytes"] == 256 * 5
    counts = []
    for path, size in sizes.items():
        replies, calls = run(dict(action="open", path=path))
        view = replies[0]["data"]
        assert view["path"] == path and len(view["entries"]) == size
        assert all(e["message"] == "base" for e in view["entries"])
        counts.append(calls)
    # A wider listing must not add a subprocess per file. Nine is the
    # measured budget including the tree and its bounded annotation walk.
    assert 0 < counts[1] <= counts[0] <= 9, counts
    version = view["version"]
    replies, calls = run(dict(action="poll", version=version), dict(action="sync_tick"),
                         dict(action="draft", expected_version=version - 1, title="", body="stale"))
    assert replies[:2] == [{"ok": True, "data": None}] * 2
    assert replies[2] == {"ok": False, "error": "stale_version"}
    assert calls == 0, calls
    # The CLI and ABI may restart between actions. Never scan on navigation.
    assert trees.read_bytes() == b"x"
    branch = [git, "-C", repo, "branch"]
    subprocess.run([*branch, "second"], check=True, env=env)
    for _ in range(3):
        reports, _ = run(dict(action="storage"))
        result = reports[0]["data"]
        assert result["views"] == 2 and result["used_bytes"] == result["shared_bytes"] == before["used_bytes"]
        assert result["baseline_bytes"] == 2 * before["baseline_bytes"]
    assert trees.read_bytes() == b"xx", "one cold tree listing per distinct tip"
    subprocess.run([*branch, "-D", "second"], check=True, env=env, stdout=subprocess.PIPE)
    reports, _ = run(dict(action="storage"))
    assert reports[0]["data"] == before and trees.read_bytes() == b"xxx"
    print("PASS cold tree budget, cross-process reuse, branch addition and removal")
    print(f"PASS Git calls for 1 and 256 entries {counts}, unchanged poll, disabled sync and stale write 0")


def check(root):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GROVE_", "GIT_"))}
    env.update(GROVE_HOME=str(root / "private"), HOME=str(root), GIT_CONFIG_NOSYSTEM="1")
    repo = root / "project with spaces"
    repo.mkdir()

    def invoke(*argv, data=None):
        return subprocess.run(argv, input=data, cwd=repo, env=env, check=True,
                              stdout=subprocess.PIPE, timeout=60).stdout

    def git(*args, data=None):
        return invoke("git", "-c", "user.name=Grove", "-c", "user.email=test@example.invalid",
                      *args, data=data)

    client = root / "client"
    invoke("cc", "-Wall", "-Wextra", "-Werror", ROOT / "zig/check_grove_abi.c",
           ROOT / "zig-out/lib/libgrove.a", "-lsqlite3", "-lz", "-lpthread", "-lm", "-ldl",
           "-o", client)
    git("init", "-qb", "main")
    cases = {
        "empty": ("", "first\n"),
        "trailing space ": ("remove\n", ""),
        'a "quote".txt': ("one\r\ntwo\r\n", "one\r\nchanged\r\n"),
        "wood\\grain": ("no newline", "no newline\n"),
        "葉.txt": ("🌿\n" * 20, "🌱\n" + "🌿\n" * 18 + "last"),
        "many": ("a\n" * 300, "b\n" * 300),
    }
    for path, (original, _) in cases.items():
        (repo / path).write_bytes(original.encode())
    sizes = {"small": 1, "wide": 256}
    for dirname, size in sizes.items():
        (repo / dirname).mkdir()
        for n in range(size):
            (repo / dirname / f"file-{n}.txt").write_bytes(b"text\n")
    git("add", ".")
    git("commit", "-qm", "base")
    head = git("rev-parse", "HEAD").decode().strip()
    check_git_budget(repo, client, env, sizes)
    requests = ["{", "null"]

    def send(action, **fields):
        requests.append(json.dumps(dict(repo=str(repo), action=action, **fields)))

    send("state")
    for path, (_, body) in cases.items():
        send("open", path=path)
        send("edit", path=path, head=head, body=body)
    send("tab", tab="changes")
    send("state")
    raw = invoke(client, data=("\n".join(requests) + "\n").encode())
    responses = [json.loads(line) for line in raw.split(b"\n") if line]
    assert len(responses) == len(requests)
    assert [r["error"] for r in responses[:2]] == ["invalid_json", "invalid_request"]
    for request, result in zip(requests[2:], responses[2:]):
        assert result["ok"], (request[:100], result.get("error"))
    for index, (name, (original, body)) in enumerate(cases.items()):
        opened, edited = responses[3 + index * 2:5 + index * 2]
        assert opened["data"]["content"] == original, name
        assert edited["data"]["edited"] and edited["data"]["content"] == body, name

    state = json.loads(invoke(ROOT / "zig-out/bin/grove", "state"))["data"]
    assert responses[-1]["data"] == state
    assert state["diff_source"] == "private"
    assert not git("status", "--porcelain")
    # Apply only to a disposable alternate index. The checkout must stay clean.
    env["GIT_INDEX_FILE"] = str(root / "scratch-index")
    git("read-tree", head)
    git("apply", "--cached", "--whitespace=nowarn", "-", data=state["diff"].encode())
    for path, (_, expected) in cases.items():
        assert git("show", ":" + path) == expected.encode(), path
    del env["GIT_INDEX_FILE"]
    assert not git("status", "--porcelain")
    print("PASS native ABI lifetime, CLI parity and stock Git patch replay")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="grove-abi-") as directory:
        check(Path(directory).resolve())
