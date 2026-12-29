"""Compare the desktop C ABI with the CLI and apply its patches using stock Git."""

import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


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
    git("add", ".")
    git("commit", "-qm", "base")
    head = git("rev-parse", "HEAD").decode().strip()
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
