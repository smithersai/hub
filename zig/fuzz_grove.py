"""Drive the built Grove CLI and HTTP server with a seeded sequence and compare each reply to a model.
A failure prints a replay command and every operation so far. GROVE_BIN selects another executable.
All files live in one temporary directory."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import http.client
import hashlib
import json
import os
from pathlib import Path
import random
import secrets
import subprocess
import sys
import tempfile

BIN = Path(os.environ.get("GROVE_BIN") or Path(__file__).resolve().parents[1] / "zig-out/bin/grove").resolve()
BRANCHES = ("experiment", "main")
ACTORS = ("cli", "http-a", "http-b")  # Each actor remembers the last version it saw.
LIMIT = 1 << 20
STATUS = {None: 200, "stale_version": 409, "stale_head": 409, "edits_stale": 409, "object_not_found": 404}
WORDS = ("alpha", "beta\r", "h\u00e9llo \u2603", "--flag", "", "\\ No newline", "tab\t ", '{"json": 1}', "wide " * 40)
KINDS = ("edit " * 9 + "open " * 4 + "branch " * 3 + "discard " * 3 + "move " * 2 + "race " * 2 + "export state restart").split()


def same(actual, expected, label):
    for key, want in expected.items():
        assert key in actual and actual[key] == want, f"{label}: {key} is {actual.get(key)!r:.500}, expected {want!r:.500}"


def fixture(branch, n):
    """Text of every file at commit n of a branch. None marks a binary file."""
    return {"README.md": f"# {branch} {n}\n", 'src/a "b".txt': f"no final newline on {branch}", "src/empty.txt": "", "src/raw.bin": None,
            "src/hello.txt": "".join(f"{branch} {i} {n if i == 4 else ''}\n" for i in range(9)),
            **({"src/only.txt": "one\r\ntwo\r\n"} if branch == "experiment" else {})}


class Model:
    """Expected private state. It never reads Grove output."""
    def __init__(self):
        self.branch, self.path, self.version = "main", "", 1
        self.heads, self.spare, self.files, self.edits = {}, {}, {}, {b: {} for b in BRANCHES}

    def tree(self):
        return self.files[self.heads[self.branch]]

    def stale(self, branch):
        return any(base != self.heads[branch] for base, _, _ in self.edits[branch].values())

    def apply(self, r):
        """Return the first expected error. A successful change raises the version by one."""
        do, path, body, head, tree = r["action"], r.get("path", ""), r.get("body", ""), self.heads[self.branch], self.tree()
        selection = (not path or path != self.path, "stale_selection")
        rules = {"branch": [(r.get("branch") not in BRANCHES, "branch_not_found")], "discard": [selection],
                 "open": [(".." in path.split("/"), "invalid_request"), (path not in ("", "src", *tree), "object_not_found")],
                 "edit": [selection, (r.get("head") != head, "stale_head"), (tree.get(path) is None, "not_text"),
                          ("\0" in body, "invalid_field"), (len(body.encode()) > LIMIT, "object_too_large"),
                          (self.stale(self.branch), "edits_stale")]}
        for bad, error in [(r.get("expected_version", self.version) != self.version, "stale_version"), *rules.get(do, [])]:
            if bad:
                return error
        if do in ("branch", "open"):  # A branch request has no path, so it returns to the top folder.
            self.branch, self.path = r.get("branch", self.branch), path
        elif do in ("edit", "discard"):
            self.edits[self.branch].pop(path, None)
            if do == "edit" and body != tree[path]:
                self.edits[self.branch][path] = (head, tree[path], body)
        if do not in ("state", "export"):
            self.version += 1

    def storage(self):
        # Enumerate whole copies independently. Include binary content and
        # count each saved replacement instead of its old file.
        invalid = any(self.stale(b) for b in BRANCHES)
        report = dict(scope="local_branch_views", basis="logical_content", views=len(BRANCHES),
                      disk_bytes=None, reason="stale_edits" if invalid else None,
                      status="unavailable" if invalid else "ready")
        if invalid:
            return dict(report, used_bytes=None, saved_bytes=None, baseline_bytes=None,
                        edit_bytes=None, shared_bytes=None, private_bytes=None)
        views = []
        for b in BRANCHES:
            tree = {**self.files[self.heads[b]], **{p: e[2] for p, e in self.edits[b].items()}}
            views.append([b"\0\x12" if text is None else text.encode() for text in tree.values()])
        full = sum(len(s) for tree in views for s in tree)
        used = sum(map(len, set.union(*map(set, views))))
        shared = sum(map(len, set.intersection(*map(set, views))))  # exactly two branches
        edits = sum(len(e[2].encode()) for b in BRANCHES for e in self.edits[b].values())
        return dict(report, used_bytes=used, saved_bytes=full-used, baseline_bytes=full,
                    edit_bytes=edits, shared_bytes=shared, private_bytes=used-shared)

    def view(self):
        mine, stale = self.edits[self.branch].get(self.path), self.stale(self.branch)
        return dict(version=self.version, storage=self.storage(), branch=self.branch, branches=list(BRANCHES), head=self.heads[self.branch], path=self.path,
                    edited=mine is not None, edits_stale=stale, content=mine[2] if mine and not stale else self.tree().get(self.path))

    def export(self, branch):
        return dict(branch=branch, changes=[dict(path=p, base=e[0], original=e[1], body=e[2]) for p, e in sorted(self.edits[branch].items())])


class Run:
    def __init__(self, root, seed):
        self.repo, self.rng, self.token = root / "project", random.Random(seed), "fuzz-" + secrets.token_urlsafe(40)
        self.server, self.ops, self.cover, self.model = None, [], Counter(), Model()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GROVE_", "XDG_"))}
        self.env.update(HOME=str(root), TMPDIR=str(root), GROVE_HOME=str(root / "private"), GIT_CONFIG_NOSYSTEM="1")
        self.env.update(dict.fromkeys(("GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"), "1700000000 +0000"))  # Keeps commit hashes stable.

    def git(self, *args):
        options = ("user.name=Test", "user.email=test@example.invalid", "maintenance.auto=false", "gc.auto=0")
        command = ["git", *(part for option in options for part in ("-c", option)), "-C", self.repo, *args]
        return subprocess.run(command, env=self.env, check=True, stdout=subprocess.PIPE, timeout=60).stdout.decode().strip()

    def setup(self):
        m = self.model
        (self.repo / "src").mkdir(parents=True)
        self.git("init", "-q", "--template=", "-b", "start")
        for branch in ("main", "experiment"):
            self.git("checkout", "-q", "-b", branch)
            for n, side in ((1, m.spare), (0, m.heads)):
                for path, text in fixture(branch, n).items():
                    (self.repo / path).write_bytes(b"\0\x12" if text is None else text.encode())
                self.git("add", ".")
                self.git("commit", "-qm", f"{branch} {n}")
                side[branch] = self.git("rev-parse", "HEAD")
                m.files[side[branch]] = fixture(branch, n)
        self.git("checkout", "-q", "main")
        (self.repo / "src/hello.txt").write_text("uncommitted owner work\n")
        (self.repo / "untracked.txt").write_text("keep me\n")
        self.baseline, self.seen = self.snapshot(), dict.fromkeys(ACTORS, m.version)
        self.serve()
        self.checkpoint()

    def serve(self):
        self.stop()
        self.server = subprocess.Popen([BIN, "serve", "--repo", self.repo, "--port", "0"], stdout=subprocess.PIPE,
                                       env={**self.env, "GROVE_API_TOKEN": self.token})
        self.port = json.loads(self.server.stdout.readline())["port"]

    def stop(self):
        if self.server:
            self.server.kill()
            self.server.communicate(timeout=10)

    def call(self, actor, request):
        """Send one request as an actor. Return its error name and data."""
        raw = json.dumps(request).encode()
        if actor == "cli":
            done = subprocess.run([BIN, "api", "--repo", self.repo], env=self.env, input=raw, capture_output=True, timeout=60)
            assert done.stdout, f"no reply, exit {done.returncode}: {done.stderr.decode(errors='replace')[-1500:]}"
            reply, code = json.loads(done.stdout), done.returncode
        else:
            link = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
            link.request("POST", "/v1/action", raw, {"Authorization": "Bearer " + self.token})
            with link.getresponse() as response:
                reply, code = json.loads(response.read()), response.status
        error = reply.get("error")
        want = int(error is not None) if actor == "cli" else STATUS.get(error, 400)
        assert code == want and reply["ok"] == (error is None), f"{actor} returned status {code}, expected {want} for {error}"
        return error, reply.get("data")

    def snapshot(self):
        return {str(p.relative_to(self.repo)): p.read_bytes() for p in self.repo.rglob("*") if p.is_file()}

    def untouched(self):
        """Compare every worktree and .git byte, then ask Git for the branch heads."""
        changed = {path for path, _ in self.snapshot().items() ^ self.baseline.items()}
        assert not changed, f"repository files changed: {sorted(changed)[:20]}"
        refs = self.git("for-each-ref", "--format=%(refname:lstrip=2) %(objectname)").splitlines()
        assert refs == [f"{b} {self.model.heads[b]}" for b in BRANCHES], f"branch refs changed: {refs}"

    def checkpoint(self):
        self.untouched()
        for actor in ACTORS[:2]:
            for branch in (None, *BRANCHES):
                error, data = self.call(actor, {"action": "export", "branch": branch} if branch else {"action": "state"})
                assert error is None, f"checkpoint {actor} {branch or 'state'} failed: {error}"
                same(data, self.model.export(branch) if branch else self.model.view(), f"checkpoint {actor} {branch or 'state'}")
        self.cover.update(checkpoint=1, stale_export=sum(map(self.model.stale, BRANCHES)))

    def choose(self):
        """Pick actors and a request from the seed and the model. Grove replies never affect the choice."""
        m, rng = self.model, self.rng
        kind, actor, tree = rng.choice(KINDS), rng.choice(ACTORS), m.tree()
        if kind in ("edit", "race", "discard") and tree.get(m.path) is None and rng.random() < .8:
            return [actor], {"action": "open", "path": rng.choice([p for p in tree if tree[p] is not None])}
        if kind in ("edit", "race") and m.stale(m.branch) and rng.random() < .4:
            return [], {"action": "move", "branch": m.branch}  # Moving back makes these edits current again.
        if kind in ("move", "restart"):
            return [], {"action": kind, "branch": rng.choice(BRANCHES)}
        r = {"action": "edit" if kind == "race" else kind}
        if kind in ("branch", "export"):
            r["branch"] = rng.choice(BRANCHES * 2 + ("ghost",) if kind == "branch" else BRANCHES)
        elif kind == "open":
            r["path"] = rng.choice([*tree, "", "src", "../home", "src/missing"])
        elif kind != "state":
            r["path"] = m.path if rng.random() < .9 else rng.choice(list(tree))
        if r["action"] == "edit":
            original = tree.get(m.path) or ""
            lines = m.edits[m.branch].get(m.path, (0, 0, original))[2].split("\n")
            at = rng.randrange(len(lines) + 1)
            lines[at:at + rng.randrange(3)] = rng.choices(WORDS, k=rng.randint(1, 3))
            r["body"] = rng.choice(["\n".join(lines[:40])] * 12 + [original] * 2 + ["", "a\0b", "x" * (LIMIT + 1)])
            r["head"] = (m.heads if rng.random() < .9 else m.spare)[m.branch]
        if kind == "race" or rng.random() < .25:
            r["expected_version"] = m.version if kind == "race" else self.seen[actor]
        return rng.sample(ACTORS, 2) if kind == "race" else [actor], r

    def step(self, actors, r):
        m, do = self.model, r["action"]
        if do == "restart":
            self.serve()
        elif do == "move":  # The owner moves a real branch. Check the old files before accepting new ones.
            self.untouched()
            m.heads[r["branch"]], m.spare[r["branch"]] = m.spare[r["branch"]], m.heads[r["branch"]]
            self.git("update-ref", f"refs/heads/{r['branch']}", m.heads[r["branch"]])
            self.baseline = self.snapshot()
        want = m.apply(r) if actors else None
        if len(actors) == 2:
            # Both requests have the same version and body, so the winner does not affect replay.
            with ThreadPoolExecutor(2) as pool:
                replies = list(pool.map(lambda actor: self.call(actor, r), actors))
        else:
            replies = [self.call(actor, r) for actor in actors]
        errors, expected = [str(e) for e, _ in replies], [str(want), want or "stale_version"][:len(actors)]
        assert sorted(errors) == sorted(expected), f"{do} returned {errors}, expected {expected}"
        self.cover.update([f"{'race' if len(actors) > 1 else do}:{want or 'ok'}", *("via " + actor for actor in actors)])
        for actor, (error, data) in zip(actors, replies):
            if error is None:
                same(data, m.export(r["branch"]) if do == "export" else m.view(), do)
                if do != "export" and len(actors) == 1:
                    self.seen[actor] = m.version


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--steps", type=int, default=60)
    options = parser.parse_args()
    if not __debug__:
        parser.error("Python assertions must be enabled")
    if options.steps < 0 or not BIN.is_file():
        parser.error(f"--steps must be zero or more and the executable must exist at {BIN}")
    with tempfile.TemporaryDirectory(prefix="grove-fuzz-") as scratch:
        run = Run(Path(scratch).resolve(), options.seed)
        try:
            run.setup()
            for i in range(1, options.steps + 1):
                run.ops.append(run.choose())
                run.step(*run.ops[-1])
                if i % 12 == 0 or i == options.steps:
                    run.checkpoint()
        except Exception as error:
            print(f"python={sys.version.split()[0]} binary_sha256={hashlib.sha256(BIN.read_bytes()).hexdigest()}"
                  f" revision={os.environ.get('GROVE_REVISION', 'local')}")
            print(f"FAIL {type(error).__name__}: {error}".replace(run.token, "[token]"))
            print(f"replay: python3 -B zig/fuzz_grove.py --seed {options.seed} --steps {len(run.ops)}",
                  *(f"{i:4} {json.dumps(op):.2000}" for i, op in enumerate(run.ops, 1)), sep="\n")
            raise SystemExit(1) from None
        finally:
            run.stop()
    print(f"PASS seed={options.seed} steps={options.steps}", *(f"{key}={n}" for key, n in sorted(run.cover.items())))


if __name__ == "__main__":
    main()
