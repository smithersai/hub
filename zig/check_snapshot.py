"""Run a signed snapshot session, restart the daemon and mirror into a second one."""
import concurrent.futures
import contextlib
import hashlib
import json
import os
import subprocess
import tempfile
import urllib.error
import urllib.request

from check_fs import BINARY, SECRET, token

REPO = "org/docs"
MAIN = "/repos/org/docs/refs/main"
COMMITS = "/repos/org/docs/commits"


def launch(directory, *options):
    return subprocess.Popen(
        [BINARY, "--port", "0", "--dir", directory, "--owner", "ada", *options],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={**os.environ, "SMITHERS_HUB_AUTH_SECRET": SECRET.decode(), "SMITHERS_HUB_PEER_TOKEN": token("ada")},
    )


@contextlib.contextmanager
def daemon(directory, *options):
    with launch(directory, *options) as process:
        try:
            line = process.stdout.readline()
            assert line, process.stderr.read()
            yield json.loads(line)["url"]
        finally:
            # No graceful shutdown or explicit checkpoint to help recovery.
            process.kill()
            process.wait(timeout=5)


def call(url, path, method="GET", data=None, actor="ada", expected=(200,), scope=None):
    if data is not None and not isinstance(data, bytes):
        data = json.dumps(data).encode()
    headers = {"Authorization": "Bearer " + token(actor, scope)}
    request = urllib.request.Request(url + "/v1" + path, data, headers, method=method)
    try:
        response = urllib.request.urlopen(request, timeout=10)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        result = response.read()
        assert response.status in expected, (path, response.status, result[:400])
        assert response.headers["cache-control"] == "private, no-store"
        if response.headers.get_content_type() == "application/json":
            return json.loads(result)
        return result


def check(directory, mirror):
    with daemon(directory, "--create-snapshot", REPO, "--grant-role", REPO, "bob", "viewer") as source:
        data = os.urandom(4097)
        sha = call(source, "/blobs/auto", "PUT", data, expected=(201,))["sha256"]
        assert sha == hashlib.sha256(data).hexdigest()
        path = "/blobs/" + sha
        call(source, path, actor="bob", expected=(403,))
        put = dict(op="put", path="dir/file", sha256=sha)
        commit = dict(targetRef="main", message="save", delta=[put])
        first = call(source, COMMITS, "POST", commit, expected=(201,))
        assert call(source, path, actor="bob") == data
        call(source, path, scope=["org/other"], expected=(403,))
        box = dict(sandboxId="draft", mounts=[dict(repoId=REPO)])
        call(source, "/sandboxes", "POST", box, expected=(201,))

        def save(index):
            change = dict(repoId=REPO, op="mkdir", path=f"draft-{index}")
            checkpoint = dict(expectedGeneration=1, overlay=[change, dict(put, repoId=REPO)])
            return call(source, "/sandboxes/draft/overlay", "PUT", checkpoint, expected=(200, 409))

        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            attempts = list(pool.map(save, range(5)))
        winners = [result for result in attempts if result.get("generation") == 2]
        assert len(winners) == 1
        assert sum(result.get("tag") == "HubConflictError" for result in attempts) == 4

    with daemon(directory) as source:
        assert call(source, "/sandboxes/draft") == winners[0]
        assert call(source, path) == data
        options = ["--sync-from", source, REPO, "main"]
        with daemon(mirror, *options) as target:
            assert call(target, MAIN)["commitId"] == first["commitId"]
            assert call(target, path) == data
            assert call(target, COMMITS + "/" + first["commitId"]) == first
            call(target, path, actor="bob", expected=(403,))

        second = call(source, COMMITS, "POST", dict(commit, message="next"), expected=(201,))
        with launch(mirror, *options, "--expected-head", second["commitId"]) as stale:
            try:
                _, error = stale.communicate(timeout=10)
                assert stale.returncode != 0 and b"conflict" in error
            finally:
                stale.kill()
        with daemon(mirror, *options, "--expected-head", first["commitId"]) as target:
            assert call(target, MAIN)["commitId"] == second["commitId"]

    with daemon(directory, "--revoke-role", REPO, "bob") as source:
        call(source, path, actor="bob", expected=(403,))
        call(source, MAIN, actor="bob", expected=(403,))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as primary, tempfile.TemporaryDirectory() as replica:
        check(primary, replica)
    print("native Hub signed snapshots, generation race, hard stop, peer CAS and revocation passed")
