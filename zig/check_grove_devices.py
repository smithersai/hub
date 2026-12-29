"""Sync independent clones of one bare origin through the built Grove CLI and API.
Device A uses `grove serve`. The others start one CLI process per action. Each has its own Grove home.
GROVE_BIN selects another executable. Pass one or more scenario names to replay a failure."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import select
import shlex
import subprocess
import sys
import tempfile

BIN = Path(os.environ.get("GROVE_BIN") or Path(__file__).resolve().parents[1] / "zig-out/bin/grove").resolve()
TOKEN = "local-test-token-" + "0" * 32
BASE = {"shared.txt": "one\ntwo\nthree\n", "mine.txt": "mine\n", ".gitignore": "*.env\n"}
SAVED = "refs/grove/sync/" + hashlib.sha256(b"main").hexdigest()
CONFIG = ("[init]\ndefaultBranch=main\n[user]\nname=Test\nemail=test@example.invalid\n[gc]\nauto=0\n"
          "[maintenance]\nauto=false\n[commit]\ngpgSign=false\n[core]\nautocrlf=false\n")
DIVERGED = "Both sides have new commits"


class Lab:
    """One origin and its devices. A publishes the base commit and the others clone it."""
    def __init__(self, root):
        self.root, self.bare, self.clock, self.devices = root, root / "origin.git", 1700000000, []
        (root / "home").mkdir(parents=True)
        (root / "home/.gitconfig").write_text(CONFIG)
        # Nothing else is inherited, so no secret or Git setting reaches a child.
        self.env = {k: os.environ[k] for k in ("PATH", "DEVELOPER_DIR") if k in os.environ}
        self.env.update(HOME=str(root / "home"), TMPDIR=str(root), LC_ALL="C", GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
        self.git(root, "init", "-q", "--bare", "--template=", "-b", "main", self.bare)

    def setup(self, names):
        a = Device(self, "A")
        a.serve()
        self.base = a.commit("base", BASE)
        a.held("off", "Sync is off", None)
        assert self.origin() == {}, "origin changed before consent"
        a.sync("synced", enabled=True)
        for name in names[1:]:
            Device(self, name).sync("synced", enabled=True)

    def git(self, at, *args, ok=0):
        self.clock += 1
        dates = dict.fromkeys(("GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"), f"{self.clock} +0000")
        done = subprocess.run(["git", "-C", at, *args], env={**self.env, **dates}, stdin=subprocess.DEVNULL,
                              capture_output=True, encoding="utf-8", timeout=60)
        assert done.returncode == ok, f"git {args} exited {done.returncode}: {done.stderr}"
        return done.stdout.strip()

    def refs(self, at):
        """Every ref a person can see. Git itself may add origin/HEAD during a fetch."""
        rows = (row.split() for row in self.git(at, "for-each-ref", "--format=%(refname) %(objectname)").splitlines())
        return {ref: oid for ref, oid in rows if not ref.startswith("refs/grove/") and ref != "refs/remotes/origin/HEAD"}

    def origin(self):
        return self.refs(self.bare) if self.bare.exists() else {}

    def tip(self, branch="main"):
        return self.origin().get("refs/heads/" + branch)

    def move(self, oid):
        """Rewrite or delete main on origin, as a forced push does."""
        self.git(self.bare, "update-ref", *(("refs/heads/main", oid) if oid else ("-d", "refs/heads/main")))


class Device:
    def __init__(self, lab, name):
        self.lab, self.name, self.repo, self.server = lab, name, lab.root / name, None
        self.env = {**lab.env, "GROVE_HOME": str(lab.root / f"{name} private"), "GROVE_TEST_FILE_REMOTE": "1"}
        lab.git(lab.root, "clone", "-q", "--template=", "-c", f"user.name={name}", lab.bare.as_uri(), self.repo)
        lab.devices.append(self)

    def serve(self):
        self.stop()
        self.server = subprocess.Popen([BIN, "serve", "--repo", self.repo, "--port", "0"], stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, env={**self.env, "GROVE_API_TOKEN": TOKEN})
        assert select.select([self.server.stdout], [], [], 20)[0], "grove serve did not start"
        self.port = json.loads(self.server.stdout.readline())["port"]

    def stop(self):
        if self.server:
            self.server.kill()
            self.server.communicate(timeout=10)

    def act(self, action, **fields):
        """Send one owner action through the API if it runs, else through the CLI."""
        if self.server:
            link = http.client.HTTPConnection("127.0.0.1", self.port, timeout=90)
            link.request("POST", "/v1/action", json.dumps({"action": action, **fields}), {"Authorization": "Bearer " + TOKEN})
            with link.getresponse() as response:
                reply, done = json.loads(response.read()), response.status == 200
        else:
            flags = [part for k, v in fields.items() for part in ("--" + k, str(v).lower() if isinstance(v, bool) else v)]
            process = subprocess.run([BIN, action, "--repo", self.repo, *flags], env=self.env, stdin=subprocess.DEVNULL,
                                     capture_output=True, encoding="utf-8", timeout=90)
            assert process.stdout, process.stderr
            reply, done = json.loads(process.stdout), process.returncode == 0
        assert done and reply["ok"], f"{self.name} {action} {fields}: {reply.get('error')}"
        return reply["data"]

    def git(self, *args, **options):
        return self.lab.git(self.repo, *args, **options)

    def text(self, *paths):
        return "".join((self.repo / path).read_text() for path in paths)

    def commit(self, message, files, branch="main"):
        if branch != "main":
            self.git("checkout", "-q", branch, "--")
        for path, body in files.items():
            (self.repo / path).write_text(body)
        self.git("add", "-Af", "--", *files)
        self.git("commit", "-qm", message)
        oid = self.git("rev-parse", "HEAD")
        if branch != "main":
            self.git("checkout", "-q", "main", "--")
        return oid

    def edit(self, path, body):
        """Save a private edit. It must not reach the working copy."""
        before, opened = self.snap(), self.act("open", path=path)
        assert self.act("edit", path=path, head=opened["head"], body=body)["edited"] and self.snap() == before
        return dict(path=path, base=opened["head"], original=opened["content"], body=body)

    def hook(self, *commands):
        """Run commands once, in a clean environment, between Git's look at origin and its push."""
        path = self.repo / ".git/hooks/pre-push"
        path.parent.mkdir(exist_ok=True)
        clean = shlex.join(["env", "-i", *(f"{k}={v}" for k, v in self.env.items())])
        lines = [f"{clean} {shlex.join(map(str, command))} >/dev/null" for command in commands]
        path.write_text("\n".join(["#!/bin/sh", "set -e", "cat >/dev/null", f"rm {shlex.quote(str(path))}", *lines, ""]))
        path.chmod(0o755)

    def snap(self):
        """All that sync must keep: HEAD, refs, the index with its conflict stages, and every file."""
        files = {str(p.relative_to(self.repo)): p.read_bytes() for p in self.repo.rglob("*")
                 if p.is_file() and p.relative_to(self.repo).parts[0] != ".git"}
        return dict(head=self.git("symbolic-ref", "HEAD"), refs=self.lab.refs(self.repo), index=self.git("ls-files", "-s"), files=files)

    def world(self):
        return self.snap(), self.lab.origin()

    def sync(self, state, branch="main", words="", agreed=None, **fields):
        """Check once and compare the reported state with what Git says on both sides."""
        got = self.act("sync", branch=branch, **fields)["sync"]
        head, tip = self.lab.refs(self.repo).get("refs/heads/" + branch), self.lab.tip(branch)
        good = got["state"] == state and words in got["message"] and got["enabled"] == (state != "off")
        if state != "off":
            good = good and (got["local"], got["remote"], got["agreed"]) == (head, tip, head if state == "synced" else agreed)
        assert good and (state != "synced" or head == tip), f"{self.name} {branch}: expected {state} {words!r} agreed={agreed}, got {got}"
        assert (got["failures"] > 0) == (state == "error"), got
        return got

    def held(self, state, words, agreed, branch="main"):
        """A background check, then an explicit one. Neither may change anything on either side."""
        before = self.world()
        assert self.act("sync_tick", branch=branch) is None and self.world() == before, f"{self.name}: background check moved something"
        got = self.sync(state, branch, words, agreed)
        assert self.world() == before, f"{self.name}: {state} moved something"
        return got

    def follow(self, branch="main"):
        """A background check must bring both sides together and leave every other branch alone."""
        before, ref = (self.lab.refs(self.repo), self.lab.origin()), "refs/heads/" + branch
        assert before[0].get(ref) != before[1].get(ref), "nothing to sync"
        self.act("sync_tick", branch=branch)
        after = self.lab.refs(self.repo), self.lab.origin()
        moved = {name for old, new in zip(before, after) for name, _ in old.items() ^ new.items()}
        assert ref in moved and moved <= {ref, "refs/remotes/origin/" + branch}, f"{self.name} {branch}: background check moved {moved}"
        self.sync("synced", branch)

    def renew(self):
        """Turn sync off and on. Only the second step may move a branch."""
        before = self.world()
        self.sync("off", enabled=False)
        assert self.world() == before
        self.sync("synced", enabled=True)


def round_trip(lab):
    a, b, c = lab.devices
    (c.repo / "loose.txt").write_text("untracked on C\n")
    (a.repo / "run.sh").touch(0o755)
    a.commit("A1", {"shared.txt": "one\ntwo\nfrom A\n", "run.sh": "#!/bin/sh\n"})
    a.git("rm", "-q", "mine.txt")
    a.commit("A2", {"new.txt": "new\n"})
    assert lab.tip() == lab.base  # A commit alone sends nothing.
    a.follow()
    b.follow()
    b.commit("B1", {"b.txt": "b\n"})
    b.commit("B2", {"shared.txt": "from B\ntwo\nfrom A\n"})
    b.follow()
    a.follow()
    c.follow()  # Four commits from two authors arrive at once.
    want = a.snap()
    assert "mine.txt" not in want["files"] and want["files"]["shared.txt"] == b"from B\ntwo\nfrom A\n"
    for device in lab.devices:
        assert device.git("log", "--reverse", "--format=%an %s").splitlines() == ["A base", "A A1", "A A2", "B B1", "B B2"]
        assert device.snap()["index"] == want["index"] and os.access(device.repo / "run.sh", os.X_OK)
        device.held("synced", "same commit", None)
    assert c.snap()["files"] == {**want["files"], "loose.txt": b"untracked on C\n"}


def offline(lab):
    a, b = lab.devices
    last = a.sync("synced")["syncedAt"]
    a.commit("offline 1", {"one.txt": "1\n"})
    work = a.commit("offline 2", {"two.txt": "2\n"})
    lab.bare.rename(lab.root / "away.git")
    got = a.held("error", "Origin did not answer", lab.base)
    assert got["failures"] == 2 and got["syncedAt"] == last
    b.held("error", "Origin did not answer", lab.base)
    a.serve()  # The agreement and the failure count outlive the process.
    assert a.held("error", "Origin did not answer", lab.base)["failures"] == 4
    (lab.root / "away.git").rename(lab.bare)
    assert lab.tip() == lab.base
    a.follow()
    b.follow()
    assert lab.tip() == work and b.text("one.txt", "two.txt") == "1\n2\n"


def receive(lab):
    a, b = lab.devices
    private = b.edit("shared.txt", "private on B\n")
    (b.repo / "mine.txt").write_text("staged\n")
    b.git("add", "mine.txt")
    (b.repo / "mine.txt").write_text("unstaged\n")
    (b.repo / "notes.txt").write_text("untracked on B\n")
    a.commit("A1", {"shared.txt": "from A\n"})
    a.follow()
    b.held("pending", "private edits", lab.base)
    assert b.act("export", branch="main")["changes"] == [private] and private["original"] == BASE["shared.txt"]
    b.act("discard", path="shared.txt")
    b.held("pending", "Commit or undo", lab.base)
    b.git("stash", "push", "-q")
    b.follow()
    b.git("stash", "pop", "-q", "--index")
    assert b.git("show", ":mine.txt") == "staged" and b.text("shared.txt", "mine.txt", "notes.txt") == "from A\nunstaged\nuntracked on B\n"
    # Private edits do not stop a push, and the push does not contain them.
    private = b.edit("shared.txt", "private again\n")
    work = b.commit("B1", {"mine.txt": "unstaged\n"})
    b.follow()
    assert b.act("export", branch="main")["changes"] == [private] and b.act("state")["edits_stale"]
    a.follow()
    assert a.text("shared.txt", "mine.txt") == "from A\nunstaged\n" and not (a.repo / "notes.txt").exists()
    b.act("discard", path="shared.txt")
    a.commit("A2", {"notes.txt": "tracked by A\n"})
    a.follow()
    b.held("error", "untracked file", work)
    (b.repo / "notes.txt").rename(b.repo / "kept.txt")
    b.follow()
    assert b.text("notes.txt", "kept.txt") == "tracked by A\nuntracked on B\n"


def diverge(lab):
    a, b, c = lab.devices
    theirs = a.commit("A line", {"shared.txt": "one\nA\nthree\n"})
    ours = b.commit("B line", {"shared.txt": "one\nB\nthree\n"})
    a.follow()
    b.held("conflict", DIVERGED, lab.base)
    b.git("merge", "-q", SAVED, ok=1)
    assert "UU shared.txt" in b.git("status", "--porcelain")
    b.held("conflict", DIVERGED, lab.base)  # The unfinished merge survives.
    merged = b.commit("merge", {"shared.txt": "one\nA and B\nthree\n"})
    assert b.git("rev-list", "--parents", "-1", "HEAD").split() == [merged, ours, theirs]
    for device in (b, a, c):
        device.follow()
        assert device.text("shared.txt") == "one\nA and B\nthree\n"
    # Origin moves after C looked at it and before C's push lands.
    raced = b.commit("B raced", {"raced.txt": "b\n"})
    b.git("push", "-q", "origin", f"{raced}:refs/heads/parking")
    c.commit("C work", {"c.txt": "c\n"})
    c.hook(["git", "-C", lab.bare, "update-ref", "refs/heads/main", raced])
    before = c.snap()
    c.sync("pending", words="Origin moved during the push", agreed=merged)
    assert c.snap() == before and lab.tip() == raced
    c.held("conflict", DIVERGED, merged)
    c.git("rebase", "-q", SAVED)
    for device in (c, b, a):
        device.follow()
        assert device.text("raced.txt", "c.txt") == "b\nc\n"


def rewind(lab):
    a, b = lab.devices
    two = a.commit("two", {"two.txt": "2\n"})
    a.follow()
    b.follow()
    lab.move(lab.base)
    b.held("conflict", "Origin moved back", two)
    a.sync("conflict", agreed=two, enabled=True)  # On while on is not a new consent.
    three = a.commit("three", {"three.txt": "3\n"})
    a.held("conflict", "Origin moved back", two)  # New work does not carry the removed commit back.
    b.git("reset", "-q", "--hard", lab.base)
    b.held("synced", "same commit", None)
    a.renew()
    b.follow()
    b.git("reset", "-q", "--hard", lab.base)
    b.held("conflict", "local branch moved back", three)
    b.renew()
    assert b.git("rev-parse", "main") == lab.tip() == three
    lab.move(None)
    four = a.commit("four", {"four.txt": "4\n"})
    for device in (a, b):
        device.held("conflict", "deleted on origin", three)
        device.sync("conflict", agreed=three, enabled=True)
    assert lab.origin() == {}
    b.renew()
    assert lab.tip() == three
    a.follow()
    b.follow()
    assert lab.tip() == four


def branches(lab):
    a, b = lab.devices
    for name in ("topic", "quiet"):
        a.git("branch", name)
        a.commit(name, {name + ".txt": "1\n"}, name)
    a.held("synced", "same commit", None)
    a.sync("synced", "topic", enabled=True)
    assert set(lab.origin()) == {"refs/heads/main", "refs/heads/topic"}
    b.git("fetch", "-q", "origin")
    b.git("branch", "--no-track", "topic", "origin/topic")
    first = b.sync("synced", "topic", enabled=True)["agreed"]
    on_main = b.edit("mine.txt", "private on main\n")
    (b.repo / "shared.txt").write_text("unsaved on main\n")
    b.act("branch", branch="topic")
    b.edit("topic.txt", "private on topic\n")
    second = a.commit("topic 2", {"topic.txt": "2\n"}, "topic")
    a.follow("topic")
    b.held("pending", "private edits", first, "topic")
    b.act("discard", path="topic.txt")
    want = b.snap()
    want["refs"]["refs/heads/topic"] = second
    b.follow("topic")  # Work on main does not block topic, and topic does not disturb main.
    assert b.snap() == want and b.act("export", branch="main")["changes"] == [on_main]
    linked = lab.root / "linked"
    b.git("worktree", "add", "-q", linked, "topic")
    a.commit("topic 3", {"topic.txt": "3\n"}, "topic")
    a.follow("topic")
    b.held("pending", "Another worktree", second, "topic")
    assert (linked / "topic.txt").read_text() == "2\n" and not lab.git(linked, "status", "--porcelain")
    b.git("worktree", "remove", linked)
    b.follow("topic")
    # Off stops both directions for one branch while the other stays on.
    a.sync("off", enabled=False)
    b.sync("off", "topic", enabled=False)
    unsent = a.commit("unsent", {"main.txt": "1\n"})
    a.commit("topic 4", {"topic.txt": "4\n"}, "topic")
    a.held("off", "Sync is off", None)
    a.follow("topic")
    b.held("off", "Sync is off", None, "topic")
    a.sync("synced", enabled=True)
    assert lab.tip() == unsent and "refs/heads/quiet" not in lab.origin()
    # A new origin address needs a new consent.
    other = lab.root / "other.git"
    lab.git(lab.root, "init", "-q", "--bare", "--template=", "-b", "main", other)
    a.git("remote", "set-url", "origin", other.as_uri())
    moved = a.commit("moved", {"main.txt": "2\n"})
    got = a.act("sync", branch="main", enabled=True)["sync"]
    assert (got["state"], got["agreed"]) == ("conflict", unsent) and "another address" in got["message"] and lab.refs(other) == {}
    a.act("sync", branch="main", enabled=False)
    assert a.act("sync", branch="main", enabled=True)["sync"]["agreed"] == moved
    assert lab.refs(other) == {"refs/heads/main": moved} and lab.tip() == unsent


def ignored_collision(lab):
    """A pull must not replace a file that only this device has, even if Git ignores it."""
    a, b = lab.devices
    (b.repo / "local.env").write_text("only on B\n")
    a.commit("tracked", {"local.env": "from A\n"})
    a.follow()
    b.held("error", "untracked file", lab.base)
    assert b.text("local.env") == "only on B\n"
    (b.repo / "local.env").rename(b.repo / "kept.env")
    b.follow()
    assert b.text("kept.env", "local.env") == "only on B\nfrom A\n"


def overlap(lab):
    """A slow check must not replace the newer agreement that another check saved meanwhile."""
    a = lab.devices[0]
    a.commit("slow", {"slow.txt": "1\n"})
    a.hook(["git", "-C", a.repo, "commit", "-q", "--allow-empty", "-m", "later"], [BIN, "sync", "--repo", a.repo, "--branch", "main"])
    outcome = a.act("sync", branch="main")["sync"]
    assert a.git("log", "-1", "--format=%s") == "later" and lab.tip() == a.git("rev-parse", "main"), "the inner check did not run"
    newer = lab.tip()
    assert outcome["agreed"] == newer and outcome["state"] == "synced", outcome
    lab.move(lab.base)
    a.held("conflict", "Origin moved back", newer)


def main():
    suite = ((round_trip, "ABC"), (offline, "AB"), (receive, "AB"), (diverge, "ABC"),
             (rewind, "AB"), (branches, "AB"), (ignored_collision, "AB"), (overlap, "A"))
    selected = set(sys.argv[1:])
    if not __debug__ or not BIN.is_file() or selected - {case.__name__ for case, _ in suite}:
        raise SystemExit(f"{__doc__}\nPython assertions must be enabled and the executable must exist at {BIN}")
    with tempfile.TemporaryDirectory(prefix="grove-devices-") as scratch:
        for case, names in suite:
            if selected and case.__name__ not in selected:
                continue
            lab = Lab(Path(scratch).resolve() / case.__name__)
            try:
                lab.setup(names)
                case(lab)
                print(f"PASS {case.__name__}")
            finally:
                for device in lab.devices:
                    device.stop()


if __name__ == "__main__":
    main()
