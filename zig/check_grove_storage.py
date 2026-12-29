"""Check data.storage on every workspace reply from the built Grove CLI, HTTP server and MCP agent.
Real Git repositories hold the fixtures. A Python model of raw file bytes supplies each expected number.
GROVE_BIN selects another executable. Pass one or more scenario names to replay a failure."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import sqlite3
import subprocess
import sys
import tempfile

BIN = Path(os.environ.get("GROVE_BIN") or Path(__file__).resolve().parents[1] / "zig-out/bin/grove").resolve()
OWNER = "local-test-token-" + "0" * 32
SIZES = ("used_bytes", "saved_bytes", "baseline_bytes", "shared_bytes", "private_bytes", "edit_bytes")
FIXED = {"scope": "local_branch_views", "basis": "logical_content", "disk_bytes": None}
FIELDS = {"status", "reason", "views", *SIZES, *FIXED}
SECRET = "hush"  # Many fixture names hold this word. The metric must never repeat it.
LIMIT = 1 << 20

# A plain value is a regular file, a pair is (mode, bytes) and None is a submodule.
A, README = b"A" * 100, b"R" * 10
MAIN = {"README.md": README, "src/app.txt": A, "src/copy.txt": A, "hush/only-main.bin": b"\0M" * 22,
        "link": ("120000", b"README.md"), "vendor": None, "empty": b""}
FEATURE = {"README.md": README, "src/app.txt": b"B" * 70, "moved/app.txt": ("100755", A),
           "hush/twin-a": b"T" * 33, "hush/twin-b": b"T" * 33, "as-file": b"README.md"}
# Added up by hand, so a mistake in the model cannot hide.
BOTH = dict(views=2, baseline_bytes=518, used_bytes=266, saved_bytes=252, shared_bytes=119, private_bytes=147, edit_bytes=0)


def payload(value):
    return value[1] if isinstance(value, tuple) else value


def reply_line(stream):
    assert select.select([stream], [], [], 60)[0], "Grove did not answer in 60 seconds"
    return json.loads(stream.readline())


class Lab:
    """One Git repository and the bytes that each of its branches must show."""
    def __init__(self, root, algorithm="sha1"):
        self.repo, self.algorithm, self.clock = root / "project", algorithm, 1700000000
        self.branches, self.heads, self.audited = {}, {}, set()
        self.detached = None  # The tree at a detached HEAD.
        self.broken = self.vast = False  # Broken must be refused. Vast may be refused.
        (root / "home").mkdir(parents=True)
        # Nothing else is inherited, so no secret or Git setting reaches a child.
        self.env = {k: os.environ[k] for k in ("PATH", "DEVELOPER_DIR") if k in os.environ}
        self.env.update(HOME=str(root / "home"), TMPDIR=str(root), LC_ALL="C", GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
        self.repo.mkdir()
        self.git("init", "-q", "--template=", f"--object-format={algorithm}", "-b", "main")

    def git(self, *args, data=b""):
        command = ["git", "--no-replace-objects", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
                   "-c", "core.autocrlf=false", "-C", self.repo, *args]
        done = subprocess.run(command, env=self.env, input=data, capture_output=True, timeout=60)
        assert done.returncode == 0, f"git {args} exited {done.returncode}: {done.stderr.decode(errors='replace')}"
        return done.stdout

    def oid(self, data):
        return hashlib.new(self.algorithm, b"blob %d\0" % len(data) + data).hexdigest()

    def commit(self, name, tree):
        """Commit exactly this tree on a branch. The working copy and index stay as they are."""
        self.clock += 1
        out = [f"commit refs/heads/{name}\ncommitter Test <test@example.invalid> {self.clock} +0000\ndata 4\nwork\n".encode()]
        if name in self.heads:
            out.append(f"from {self.heads[name]}\n".encode())
        out.append(b"deleteall\n")
        for path, value in tree.items():
            quoted = b'"' + b"".join(b"\\%03o" % byte for byte in os.fsencode(path)) + b'"'
            if value is None:
                out.append(b"M 160000 %s %s\n" % (b"1" * len(self.oid(b"")), quoted))
            else:
                mode, data = value if isinstance(value, tuple) else ("100644", value)
                out.append(b"M %s inline %s\ndata %d\n%s\n" % (mode.encode(), quoted, len(data), data))
        self.git("fast-import", "--quiet", data=b"".join(out))
        self.branches[name], self.heads[name] = tree, self.git("rev-parse", "--verify", f"refs/heads/{name}").decode().strip()

    def mark(self, name):
        return self.branches[name], self.heads[name]

    def place(self, name, mark):
        """Create or move a branch without a new commit."""
        self.git("update-ref", f"refs/heads/{name}", mark[1])
        self.branches[name], self.heads[name] = mark

    def delete(self, name):
        self.git("update-ref", "-d", f"refs/heads/{name}")
        del self.branches[name], self.heads[name]

    def rename(self, old, new):
        self.git("branch", "-m", old, new)
        self.branches[new], self.heads[new] = self.branches.pop(old), self.heads.pop(old)

    def detach(self, mark):
        self.git("update-ref", "--no-deref", "HEAD", mark[1])
        self.detached = mark[0]

    def attach(self):
        self.git("symbolic-ref", "HEAD", "refs/heads/main")
        self.detached = None

    def audit(self):
        """Prove that Git holds what the model says. This also catches a ref that Grove moved."""
        rows = self.git("for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads/").decode().splitlines()
        assert dict(row.split(" ") for row in rows) == self.heads, "branches differ from the model"
        for name, head in self.heads.items():
            if head in self.audited:
                continue
            found = {}
            for record in self.git("ls-tree", "-r", "-z", "--full-tree", head).split(b"\0")[:-1]:
                meta, path = record.split(b"\t", 1)
                mode, _, oid = meta.decode().split()
                found[os.fsdecode(path)] = None if mode == "160000" else (mode, oid)
            want = {path: None if value is None else (value[0] if isinstance(value, tuple) else "100644", self.oid(payload(value)))
                    for path, value in self.branches[name].items()}
            assert found == want, f"the tree of {name} differs from the model"
            self.audited.add(head)


class Client:
    """One Grove home. It models the private edits and checks every workspace reply."""
    def __init__(self, lab, home):
        self.lab, self.home, self.edits, self.branch, self.path = lab, home, {}, "", ""
        self.env = {**lab.env, "GROVE_HOME": str(home)}
        self.ways, self.turn, self.children, self.metric = ("cli",), 0, [], None

    def start(self):
        """Keep one server and one agent alive for the whole scenario, so a stale cache in either one shows."""
        self.look()
        code = self.act("pair")["pairing"]["code"]
        error, data = self.send("cli", {"action": "connect", "code": code, "name": "Moss"})
        assert error is None, error
        self.act("approve", code=code)
        pipes = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8")
        server = subprocess.Popen([BIN, "serve", "--repo", self.lab.repo, "--port", "0"],
                                  env={**self.env, "GROVE_API_TOKEN": OWNER}, **pipes)
        self.children.append(server)
        self.port = reply_line(server.stdout)["port"]
        self.agent = subprocess.Popen([BIN, "mcp", "--repo", self.lab.repo],
                                      env={**self.env, "GROVE_AGENT_TOKEN": data["token"]}, **pipes)
        self.children.append(self.agent)
        self.ways = ("cli", "http", "mcp")
        self.look()

    def stop(self):
        for child in self.children:
            child.kill()
            child.communicate(timeout=10)

    def send(self, way, request):
        """Return the error name and the data of one request."""
        raw = json.dumps(request)
        if way == "cli":
            bare = request == {"action": "state"}
            done = subprocess.run([BIN, "state" if bare else "api", "--repo", self.lab.repo], env=self.env,
                                  input="" if bare else raw, capture_output=True, encoding="utf-8", timeout=60)
            assert done.stdout, f"no reply, exit {done.returncode}: {done.stderr[-1500:]}"
            reply, good = json.loads(done.stdout), done.returncode == 0
        elif way == "http":
            link = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
            link.request("POST", "/v1/action", raw, {"Authorization": "Bearer " + OWNER})
            with link.getresponse() as response:
                reply, good = json.loads(response.read()), response.status == 200
        else:
            call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "grove_action", "arguments": request}}
            self.agent.stdin.write(json.dumps(call) + "\n")
            self.agent.stdin.flush()
            result = reply_line(self.agent.stdout)["result"]
            reply, good = json.loads(result["content"][0]["text"]), not result["isError"]
        assert reply["ok"] == good == ("error" not in reply), f"{way} status disagrees with its reply"
        return reply.get("error"), reply.get("data")

    def act(self, action, error=None, via=None, **fields):
        """Send one action, taking turns between clients. Apply it to the model and check the metric in the reply."""
        self.turn += 1
        way = via or self.ways[self.turn % len(self.ways)]
        label = f"{way} {action} branch={self.branch!r} path={fields.get('path', self.path)!r}"
        got, data = self.send(way, {"action": action, **fields})
        assert got == error, f"{label}: error is {got}, expected {error}"
        if error:
            return None
        if action == "branch":
            self.branch, self.path = fields["branch"], ""
        elif action == "open":
            self.path = fields["path"]
        elif action in ("edit", "discard"):
            name = self.branch or "main"
            saved = self.edits.setdefault(name, {})
            saved.pop(fields["path"], None)
            if action == "edit" and fields["body"].encode() != payload(self.lab.branches[name][fields["path"]]):
                saved[fields["path"]] = fields["head"], fields["body"].encode()
        self.check(data, label)
        return data

    def expected(self):
        """Every view as a list of file bodies, then plain sums. Equal bytes are one payload."""
        lab, views, edits, stale = self.lab, [], 0, False
        for name, tree in lab.branches.items():
            saved = self.edits.get(name, {})
            stale = stale or any(base != lab.heads[name] for base, _ in saved.values())
            edits += sum(len(body) for _, body in saved.values())
            views.append([saved[path][1] if path in saved else payload(value) for path, value in tree.items() if value is not None])
        if not self.branch and lab.detached is not None:
            views.append([payload(value) for value in lab.detached.values() if value is not None])
        seen = {}
        for index, view in enumerate(views):
            for body in view:
                seen.setdefault(body, set()).add(index)
        baseline, used = sum(len(body) for view in views for body in view), sum(map(len, seen))
        return stale, {**FIXED, "status": "ready", "reason": None, "views": len(views),
                       "baseline_bytes": baseline, "used_bytes": used, "saved_bytes": baseline - used,
                       "shared_bytes": sum(len(body) for body, at in seen.items() if len(at) > 1),
                       "private_bytes": sum(len(body) for body, at in seen.items() if len(at) == 1), "edit_bytes": edits}

    def check(self, data, label):
        assert isinstance(data, dict) and isinstance(data.get("storage"), dict), f"{label}: the reply has no storage"
        got = data["storage"]
        assert got.keys() == FIELDS, f"{label}: storage fields differ: {sorted(got.keys() ^ FIELDS)}"
        # Python treats 1, 1.0 and True as equal. JSON clients do not.
        assert all(got[key] is None or type(got[key]) is int for key in (*SIZES, "views")), f"{label}: {got}"
        assert SECRET not in json.dumps(got) and re.fullmatch("[a-z_]+", got["reason"] or "none"), f"{label}: a name leaked into {got}"
        stale, want = self.expected()
        if stale or self.lab.broken or (self.lab.vast and got["status"] == "unavailable"):
            # The view count may be known without sizes. Any other number is invented.
            want.update(dict.fromkeys(SIZES), status="unavailable", views=None if self.lab.vast else want["views"],
                        reason="stale_edits" if stale else got["reason"])
            assert stale or got["reason"] not in (None, "stale_edits"), f"{label}: wrong reason in {got}"
        wrong = {key: (got[key], want[key]) for key in sorted(FIELDS) if got[key] != want[key]}
        assert not wrong, f"{label}: storage has (actual, expected) {wrong}"
        self.metric = got

    def look(self):
        """Ask every client. All must report the same version. Return it."""
        self.lab.audit()
        versions = {self.act("state", via=way)["version"] for way in self.ways}
        assert len(versions) == 1, f"clients disagree on the version: {versions}"
        return versions.pop()

    def quietly(self, change, *args):
        """Change Git behind Grove's back. The version stays the same, so it cannot be the only cache key."""
        before = self.look()
        change(*args)
        assert self.look() == before, "an outside change raised the version"

    def literal(self, **want):
        got = {key: self.metric[key] for key in want}
        assert got == want, f"storage is {got}, expected {want}"

    def pick(self, branch, path):
        if self.branch != branch:
            self.act("branch", branch=branch)
        if path and self.path != path:
            self.act("open", path=path)

    def save(self, branch, path, body, error=None, head=None):
        self.pick(branch, path)
        data = self.act("edit", error=error, path=path, head=head or self.lab.heads[branch], body=body.decode())
        if not error:
            original = payload(self.lab.branches[branch][path])
            assert data["edited"] == (body != original) and data["content"].encode() == body, f"{branch}:{path} was not saved"

    def drop(self, branch, path):
        self.pick(branch, path)
        self.act("discard", path=path)


def overlap(lab, c):
    """Known sizes, then edits that add, share, replace and restore payloads."""
    c.literal(views=0, **dict.fromkeys(SIZES, 0))
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    c.look()
    c.literal(**BOTH)
    # The new body already exists in Git, so B leaves and nothing new arrives.
    c.save("feature", "src/app.txt", A)
    c.literal(views=2, baseline_bytes=548, used_bytes=196, saved_bytes=352, shared_bytes=119, private_bytes=77, edit_bytes=100)
    fresh = "枝 only in edits\r\n".encode()
    c.save("feature", "hush/twin-a", fresh)
    c.save("main", "src/copy.txt", fresh)  # Two private edits with one body.
    c.save("main", "src/copy.txt", b"longer than before\n" * 40)
    c.save("main", "src/copy.txt", b"")
    c.save("main", "src/app.txt", b"README.md")  # The same bytes as a link's text.
    held = dict(c.metric)
    c.save("main", "src/app.txt", b"lost\n", error="stale_head", head=lab.heads["feature"])
    c.save("main", "src/app.txt", b"x" * (LIMIT + 1), error="object_too_large")
    c.look()
    assert c.metric == held, "a refused edit changed the metric"
    c.save("main", "src/copy.txt", A)  # Text equal to the original removes the edit.
    c.drop("main", "src/app.txt")
    c.drop("feature", "hush/twin-a")
    c.save("feature", "src/app.txt", FEATURE["src/app.txt"])
    c.look()
    c.literal(**BOTH)


def replies(lab, c):
    """Every action that answers with a workspace carries the metric, on every client."""
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    c.save("feature", "src/app.txt", b"private\n")
    held = dict(c.metric)
    c.act("issue", title="Review", body="Ready")
    for way in c.ways:
        for action, fields in (
                ("refresh", {}), ("tab", {"tab": "changes"}), ("tab", {"tab": "issues"}), ("select", {"selected": 1}),
                ("comment", {"selected": 1, "body": "note"}), ("toggle", {"selected": 1}), ("issue", {"title": "Next", "body": ""}),
                ("chat", {"body": "hello"}), ("tab", {"tab": "runs"}), ("tab", {"tab": "code"}), ("search", {"query": "app"}),
                ("scroll", {"scroll": 7}), ("open", {"path": ""}), ("open", {"path": "src"}), ("open", {"path": "src/app.txt"}),
                ("dialog", {"dialog": "edit"}), ("draft", {"title": "", "body": "unsaved draft"})):
            c.act(action, via=way, **fields)
            assert c.metric == held, f"{way} {action} changed the metric"
        version = c.look()
        assert c.send(way, {"action": "poll", "version": version}) == (None, None)
        c.act("poll", via=way, version=version - 1)
        c.act("open", via=way, error="object_not_found", path="hush/absent")
    c.look()


def refs(lab, c):
    """Branches appear, move, change names and vanish while the version stays the same."""
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    c.look()
    c.quietly(lab.place, "hush/sprout", lab.mark("main"))
    c.literal(views=3)
    c.save("feature", "src/app.txt", b"private body\n")
    c.pick("main", "README.md")
    # Edits saved under a name that is gone belong to no view.
    c.quietly(lab.rename, "feature", "hush/renamed")
    c.literal(views=3, edit_bytes=0)
    c.quietly(lab.rename, "hush/renamed", "feature")
    c.literal(views=3, edit_bytes=13)
    kept = lab.mark("feature")
    c.quietly(lab.delete, "feature")
    c.literal(views=2, edit_bytes=0)
    c.quietly(lab.place, "feature", kept)
    c.literal(views=3, edit_bytes=13)
    c.quietly(lab.delete, "hush/sprout")
    c.quietly(lab.commit, "main", {**MAIN, "hush/new.txt": b"new\n" * 9})
    c.quietly(lab.commit, "main", MAIN)  # The file is now only in history.
    c.drop("feature", "src/app.txt")
    c.literal(**BOTH)
    c.pick("main", "")
    c.quietly(lab.delete, "feature")
    c.quietly(lab.commit, "main", {})
    c.literal(views=1, **dict.fromkeys(SIZES, 0))


def stale(lab, c):
    """One stale edit on any branch withdraws every number until it is current or gone."""
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    c.save("feature", "src/app.txt", b"private body\n")
    c.pick("main", "README.md")
    old = lab.mark("feature")
    c.quietly(lab.commit, "feature", {**FEATURE, "hush/later.txt": b"later\n"})
    c.literal(status="unavailable", reason="stale_edits")
    new = lab.mark("feature")
    c.save("main", "README.md", b"main is still current\n")
    c.act("chat", body="hello")
    c.save("feature", "src/app.txt", b"refused\n", error="edits_stale")
    c.quietly(lab.place, "feature", old)
    c.literal(status="ready", reason=None)
    c.quietly(lab.place, "feature", new)
    c.pick("main", "README.md")
    c.quietly(lab.delete, "feature")
    c.literal(status="ready", views=1)
    c.quietly(lab.place, "feature", new)
    c.literal(status="unavailable", reason="stale_edits")
    c.drop("feature", "src/app.txt")
    c.literal(status="ready", views=2, edit_bytes=22)
    c.look()


def detached(lab, c):
    """A detached HEAD is one more view only while it is the selected view."""
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    lab.commit("gone", {**FEATURE, "hush/loose.txt": b"only at HEAD\n"})
    loose = lab.mark("gone")
    lab.delete("gone")
    c.pick("main", "README.md")
    c.quietly(lab.detach, loose)
    c.literal(**BOTH)
    assert c.act("branch", branch="")["branch"] == ""
    c.look()
    c.literal(views=3)
    c.quietly(lab.detach, lab.mark("main"))  # A second view of the same files.
    c.literal(views=3, used_bytes=BOTH["used_bytes"])
    c.act("branch", branch="feature")
    c.literal(**BOTH)
    c.act("branch", branch="")
    c.quietly(lab.attach)
    c.literal(**BOTH)


def excluded(lab, c):
    """Working files, the index, tags, remote branches, stashes, worktrees and replacements do not count."""
    lab.commit("main", MAIN)
    lab.commit("feature", FEATURE)
    lab.commit("gone", {"hush/elsewhere.txt": b"on no branch\n" * 30})
    other = lab.mark("gone")[1]
    lab.delete("gone")
    lab.git("reset", "-q", "--hard")

    def working_files():
        (lab.repo / "README.md").write_text("unsaved owner work\n")
        (lab.repo / "hush/untracked.txt").write_text("untracked\n")
        (lab.repo / ".git/info").mkdir(exist_ok=True)
        (lab.repo / ".git/info/exclude").write_text("build/\n")
        (lab.repo / "build").mkdir()
        (lab.repo / "build/output").write_bytes(b"o" * 5000)
        (lab.repo / "staged.txt").write_text("staged\n")
        lab.git("add", "staged.txt")

    c.quietly(working_files)
    # A tag named main hides the branch from any lookup that uses the short name.
    for ref in ("refs/tags/main", "refs/remotes/origin/main", "refs/stash", "refs/grove/sync/test"):
        c.quietly(lab.git, "update-ref", ref, other)
    c.quietly(lab.git, "worktree", "add", "-q", "--detach", lab.repo.parent / "linked", other)
    c.quietly(lab.git, "replace", lab.oid(A), lab.oid(README))
    c.literal(**BOTH)


def scopes(lab, c):
    """Private edits stay in one home and one repository, even when the files are the same."""
    neighbor = Lab(lab.repo.parent / "neighbor")
    for place in (lab, neighbor):
        place.commit("main", MAIN)
        place.commit("feature", FEATURE)
    guest, beside = Client(lab, lab.repo.parent / "other home"), Client(neighbor, c.home)
    everyone = (c, guest, beside)
    for client in everyone:
        client.look()
        client.literal(**BOTH)
    c.quietly(guest.save, "feature", "src/app.txt", b"guest only\n")
    c.literal(**BOTH)
    c.quietly(beside.save, "main", "src/app.txt", b"neighbor only\n" * 3)
    c.literal(**BOTH)
    c.save("main", "README.md", b"mine\n")
    c.pick("main", "")
    guest.pick("main", "")
    for client, edits in zip(everyone, (5, 11, 42)):
        client.look()
        client.literal(status="ready", edit_bytes=edits)
    lab.commit("feature", {**FEATURE, "hush/later.txt": b"later\n"})
    for client, status in zip(everyone, ("ready", "unavailable", "ready")):
        client.look()
        client.literal(status=status)


def recovery(lab, c):
    """A broken local DB is a failed request. A missing file size is a valid report with nulls."""
    lab.commit("main", MAIN)
    c.save("main", "README.md", b"retained\n")
    held = c.act("state")
    db, = c.home.glob("*.db")
    # Move the entire fixture as one unit, including any WAL sidecars.
    aside = c.home.with_suffix(".held")
    c.home.rename(aside)
    c.home.mkdir(mode=0o700)
    try:
        db.mkdir()
        for way in c.ways:
            c.act("poll", via=way, version=held["version"], error="storage_open_failed")
        db.rmdir()
        db.write_bytes(b"unreadable private test fixture" * 50)
        for way in c.ways:
            c.act("state", via=way, error="corrupt_object")
        db.unlink()
    finally:
        c.home.rename(c.home.with_suffix(".failed"))
        aside.rename(c.home)

    # Refuse the last UPDATE after the replacement and meter invalidation.
    # A failed request must leave the old version, text and totals together.
    def execute(sql):
        con = sqlite3.connect(db)
        try:
            con.executescript(sql)
        finally:
            con.close()
    execute("""CREATE TRIGGER reject_edit AFTER UPDATE ON grove_edits
               BEGIN SELECT RAISE(ABORT, 'private details stay local'); END;""")
    c.save("main", "README.md", b"refused\n", error="storage_unavailable")
    execute("DROP TRIGGER reject_edit")
    for way in c.ways:
        state = c.act("state", via=way)
        assert state["version"] == held["version"] and state["content"] == "retained\n"
        assert state["storage"] == held["storage"]
    c.save("main", "README.md", b"explicit new save\n")
    c.look()


def missing(lab, c):
    """A lost object on a branch that nobody is viewing makes the total unknown."""
    lab.commit("main", MAIN)
    lost = b"\0lost" * 9
    # Break the repository before anyone can measure the new commit.
    lab.commit("feature", {**FEATURE, "hush/lost.bin": lost})
    oid, away = lab.oid(lost), lab.repo.parent / "held-object"
    file = lab.repo / ".git/objects" / oid[:2] / oid[2:]
    file.rename(away)
    lab.broken = True
    c.look()
    c.act("open", path="README.md")
    c.literal(status="unavailable")
    file.parent.mkdir(exist_ok=True)
    away.rename(file)
    lab.broken = False
    c.look()
    c.literal(status="ready", views=2)


def names(lab, c):
    """Unusual paths and a file too large to show still count byte for byte."""
    large = b"\0" + b"L" * (3 * LIMIT)
    lab.commit("main", {"README.md": README, "tab\there": b"1", "line\nbreak": b"22", 'quote"\\': b"333", "-dash": b"4444",
                        ":(glob)*": b"55555", " lead": b"666666", "枝/葉": b"7777777", "bad\udcff": b"88888888",
                        "160000 commit": b"999999999", "a/b/c/d/e/f": b"deep", "hush/large.bin": large})
    lab.commit("hush/deep/葉", {"other": large, "tab\there": b"22"})
    c.look()
    c.literal(views=2, baseline_bytes=61 + 2 * len(large), used_bytes=59 + len(large), shared_bytes=2 + len(large))


def vast(lab, c):
    """Grove lists at most 1000 branches. The metric must count all of them or decline."""
    lab.commit("main", MAIN)
    lab.commit("b", FEATURE)
    mark = lab.mark("b")
    lab.delete("b")
    extra = [f"b{i:04}" for i in range(1030)]
    lab.git("update-ref", "--stdin", data="".join(f"create refs/heads/{name} {mark[1]}\n" for name in extra).encode())
    for name in extra:
        lab.branches[name], lab.heads[name] = mark
    lab.vast = True
    lab.audit()
    c.act("state", via="cli")
    print(f"     {len(lab.heads)} branches: {c.metric['status']} {c.metric['reason'] or 'exact'}")


def supports_sha256(scratch):
    env = {k: os.environ[k] for k in ("PATH", "DEVELOPER_DIR") if k in os.environ}
    done = subprocess.run(["git", "init", "-q", "--template=", "--object-format=sha256", scratch / "probe"],
                          env={**env, "HOME": str(scratch), "GIT_CONFIG_NOSYSTEM": "1"}, capture_output=True, timeout=60)
    return done.returncode == 0


def main():
    suite = (overlap, replies, refs, stale, detached, excluded, scopes, recovery, missing, names, vast)
    both = (overlap, refs, stale)  # These also run on a SHA-256 repository.
    selected = set(sys.argv[1:])
    if not __debug__ or not BIN.is_file() or selected - {case.__name__ for case in suite}:
        raise SystemExit(f"{__doc__}\nPython assertions must be enabled and the executable must exist at {BIN}")
    with tempfile.TemporaryDirectory(prefix="grove-storage-") as scratch:
        scratch = Path(scratch).resolve()
        modern = supports_sha256(scratch)
        for case in suite:
            if selected and case.__name__ not in selected:
                continue
            for algorithm in ("sha1", "sha256") if case in both else ("sha1",):
                if algorithm == "sha256" and not modern:
                    print(f"SKIP {case.__name__} sha256: this Git cannot create the repository", flush=True)
                    continue
                root = scratch / f"{case.__name__}-{algorithm}"
                lab = Lab(root, algorithm)
                client = Client(lab, root / "private")
                try:
                    client.start()
                    case(lab, client)
                except Exception:
                    print(f"FAIL {case.__name__} {algorithm}\nreplay: python3 -B zig/check_grove_storage.py {case.__name__}", flush=True)
                    raise
                finally:
                    client.stop()
                print(f"PASS {case.__name__} {algorithm}", flush=True)


if __name__ == "__main__":
    main()
