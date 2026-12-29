//! Optional sync of one local branch with the branch of the same name on
//! `origin`. It is off until setEnabled, moves either side only by fast-forward
//! and stops with a visible conflict for anything else.
//!
//! Limits:
//! - Origin must be one plain HTTPS address without a name or password. Git's
//!   credential helpers sign in. Redirects are refused, so some hosts need the
//!   full address that ends in `.git`.
//! - Sync never forces, deletes, sends tags or creates a missing local branch.
//! - A pull waits for private Grove edits and for uncommitted changes to tracked
//!   files. It never enters another worktree.
//! - Git has no lock that spans two commands. Between the last check and the
//!   update someone can switch branches or rewind origin. Git's own checks still
//!   prevent a lost commit.
//! - The size of a fetch is limited only by the time limit of git.exec.
//!
//! `step` can hold the network for minutes. It writes to SQLite once, at the
//! end, so it is safe, and better, to call it outside a transaction.
const std = @import("std");
const c = @import("system");
const h = @import("common.zig");
const git = @import("grove_git.zig");
const overlay = @import("grove_overlay.zig");
const Str = h.Str;
const eq = h.eq;

const State = enum { off, pending, synced, conflict, @"error" };
const Outcome = struct { state: State, message: Str };

pub fn currentSchema(db: h.Db) !bool {
    return db.exists("SELECT 1 FROM pragma_table_info('grove_sync') WHERE name='generation'", .{});
}

pub fn init(db: h.Db) !void {
    try overlay.init(db);
    try db.exec(
        \\CREATE TABLE IF NOT EXISTS grove_sync(
        \\  branch TEXT PRIMARY KEY,
        \\  enabled INTEGER NOT NULL,
        \\  state TEXT NOT NULL,
        \\  message TEXT NOT NULL,
        \\  origin TEXT,
        \\  agreed TEXT,
        \\  local TEXT,
        \\  remote TEXT,
        \\  checked INTEGER,
        \\  synced INTEGER,
        \\  failures INTEGER NOT NULL DEFAULT 0,
        \\  generation INTEGER NOT NULL DEFAULT 0
        \\) STRICT;
    );
    // Check again under openDb's write transaction. Another process may
    // already have upgraded the database while this one waited for the lock.
    if (!try currentSchema(db))
        try db.exec("ALTER TABLE grove_sync ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
}

fn optional(rows: h.Rows, i: c_int) !?Str {
    return if (rows.isNull(i)) null else try rows.copy(i);
}

fn time(rows: h.Rows, i: c_int) ?i64 {
    return if (rows.isNull(i)) null else rows.int(i);
}

/// JSON. `agreed` is the last commit that both sides had. Times are in
/// milliseconds. `failures` counts failed checks since the last good one.
pub fn status(db: h.Db, branch: Str) !Str {
    const rows = try db.query("SELECT enabled,state,message,origin,agreed,local,remote,checked,synced,failures FROM grove_sync WHERE branch=?", .{branch});
    defer rows.deinit();
    const known = try rows.next();
    return std.json.Stringify.valueAlloc(db.a, .{
        .branch = branch,
        .enabled = known and rows.int(0) != 0,
        .state = if (known) try rows.copy(1) else @as(Str, "off"),
        .message = if (known) try rows.copy(2) else @as(Str, "Sync is off."),
        .origin = if (known) try optional(rows, 3) else null,
        .agreed = if (known) try optional(rows, 4) else null,
        .local = if (known) try optional(rows, 5) else null,
        .remote = if (known) try optional(rows, 6) else null,
        .checkedAt = if (known) time(rows, 7) else null,
        .syncedAt = if (known) time(rows, 8) else null,
        .failures = if (known) rows.int(9) else 0,
    }, .{});
}

/// Turning sync off and on again accepts the current origin and both current
/// heads as a new start. That is how a person resolves a rewind, a deletion or
/// a changed origin. Turning it on while it is on changes nothing.
pub fn setEnabled(db: h.Db, branch: Str, enabled: bool) !void {
    try checkBranch(branch);
    if (!enabled) return db.run("UPDATE grove_sync SET enabled=0,state='off',message='Sync is off.',generation=generation+1 WHERE branch=? AND enabled=1", .{branch});
    try db.run(
        \\INSERT INTO grove_sync(branch,enabled,state,message) VALUES(?,1,'pending','Waiting for the first check.')
        \\ON CONFLICT(branch) DO UPDATE SET enabled=1,state=excluded.state,message=excluded.message,
        \\  origin=NULL,agreed=NULL,local=NULL,remote=NULL,checked=NULL,synced=NULL,failures=0,generation=generation+1
        \\WHERE grove_sync.enabled=0
    , .{branch});
}

/// Makes one attempt. Git and network failures go into the status, not to the
/// caller. The next call tries again.
pub fn step(db: h.Db, io: std.Io, repo: Str, branch: Str) !void {
    const files = if (c.getenv("GROVE_TEST_FILE_REMOTE")) |value| eq(std.mem.span(value), "1") else false;
    return stepWith(db, io, repo, branch, files);
}

fn stepWith(db: h.Db, io: std.Io, repo: Str, branch: Str, files: bool) !void {
    try checkBranch(branch);
    var run: Run = .{
        .db = db,
        .io = io,
        .repo = repo,
        .branch = branch,
        .ref = try std.mem.concat(db.a, u8, &.{ "refs/heads/", branch }),
        .files = files,
    };
    const generation = blk: {
        const rows = try db.query("SELECT origin,agreed,generation FROM grove_sync WHERE branch=? AND enabled=1", .{branch});
        defer rows.deinit();
        if (!try rows.next()) return;
        run.origin = try optional(rows, 0);
        run.agreed = try optional(rows, 1);
        break :blk rows.int(2);
    };
    const outcome = run.advance() catch |err| try failed(err, "Git could not check this repository. The next check will try again.");
    try publish(run, generation, outcome, std.Io.Timestamp.now(io, .real).toMilliseconds());
}

// A timestamp or head can repeat. An accepted result and a change of consent
// each retire the generation that a check read before contacting Git.
fn publish(run: Run, generation: i64, outcome: Outcome, now: i64) !void {
    try run.db.run(
        \\UPDATE grove_sync SET state=?1,message=?2,origin=?3,agreed=?4,local=?5,remote=?6,checked=?7,
        \\  synced=CASE WHEN ?8 THEN ?7 ELSE synced END,failures=CASE WHEN ?9 THEN failures+1 ELSE 0 END,generation=generation+1
        \\WHERE branch=?10 AND enabled=1 AND generation=?11
    , .{
        @as(Str, @tagName(outcome.state)),
        outcome.message,
        run.origin,
        run.agreed,
        run.local,
        run.remote,
        now,
        outcome.state == .synced,
        outcome.state == .@"error",
        run.branch,
        generation,
    });
}

fn failed(err: anyerror, message: Str) anyerror!Outcome {
    return switch (err) {
        error.OutOfMemory, error.Canceled => err,
        else => .{ .state = .@"error", .message = message },
    };
}

fn pending(message: Str) Outcome {
    return .{ .state = .pending, .message = message };
}

fn conflict(message: Str) Outcome {
    return .{ .state = .conflict, .message = message };
}

const Run = struct {
    db: h.Db,
    io: std.Io,
    repo: Str,
    branch: Str,
    ref: Str,
    files: bool,
    origin: ?Str = null,
    agreed: ?Str = null,
    local: ?Str = null,
    remote: ?Str = null,

    /// Repository hooks run as usual: a pre-push hook may check for secrets or
    /// upload large files.
    fn exec(s: *Run, args: []const Str) anyerror!Str {
        const fixed = [_]Str{
            "--no-replace-objects",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "-c",
            if (s.files) "protocol.file.allow=always" else "protocol.file.allow=never",
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.lowSpeedLimit=1000",
            "-c",
            "http.lowSpeedTime=20",
            "-c",
            "remote.origin.mirror=false",
            "-c",
            "push.followTags=false",
            "-c",
            "push.gpgSign=false",
            "-c",
            "push.pushOption=",
        };
        return git.exec(s.db.a, s.io, s.repo, try std.mem.concat(s.db.a, Str, &.{ &fixed, args }), 64 << 10);
    }

    fn head(s: *Run, ref: Str) anyerror!?Str {
        return find(try s.exec(&.{ "for-each-ref", "--format=%(objectname) %(refname)", ref }), ' ', ref);
    }

    fn remoteHead(s: *Run) anyerror!?Str {
        return find(try s.exec(&.{ "ls-remote", "--refs", "origin", s.ref }), '\t', s.ref);
    }

    /// True when `new` contains `old`. Unlike merge-base --is-ancestor, this
    /// keeps "no" apart from a Git failure.
    fn contains(s: *Run, new: Str, old: Str) anyerror!bool {
        const not_new = try std.mem.concat(s.db.a, u8, &.{ "^", new });
        return (try s.exec(&.{ "rev-list", "--max-count=1", old, not_new, "--" })).len == 0;
    }

    fn agree(s: *Run, oid: Str) Outcome {
        s.local = oid;
        s.remote = oid;
        s.agreed = oid;
        return .{ .state = .synced, .message = "Both sides have the same commit." };
    }

    fn advance(s: *Run) anyerror!Outcome {
        const missing = "This repository has no usable remote named origin.";
        // These print the addresses after every url.*.insteadOf rewrite.
        const url = line(s.exec(&.{ "remote", "get-url", "--all", "origin" }) catch |err| return failed(err, missing));
        const push_url = line(s.exec(&.{ "remote", "get-url", "--push", "--all", "origin" }) catch |err| return failed(err, missing));
        if (!safeRemote(url, s.files) or !eq(url, push_url))
            return .{ .state = .@"error", .message = "Origin must be one HTTPS address, without a name or password, for both fetch and push." };
        if (s.origin) |known| {
            if (!eq(known, url)) return conflict("Origin now has another address. Turn sync off and on to accept it.");
        } else s.origin = url;

        s.local = try s.head(s.ref);
        s.remote = s.remoteHead() catch |err| return failed(err, "Origin did not answer or refused access. The next check will try again.");
        const local = s.local orelse return conflict("The local branch does not exist. Origin was not changed.");
        if (s.remote == null) {
            if (s.agreed != null) return conflict("The branch was deleted on origin. The local branch was kept.");
            return s.push(local);
        }
        if (eq(local, s.remote.?)) return s.agree(local);

        // A private ref keeps the commit from collection and leaves the
        // person's own origin/* refs alone. The hash avoids a/b against a.
        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(s.branch, &digest, .{});
        const saved = try std.fmt.allocPrint(s.db.a, "refs/grove/sync/{x}", .{&digest});
        const spec = try std.mem.concat(s.db.a, u8, &.{ "+", s.ref, ":", saved });
        _ = s.exec(&.{
            "fetch",                 "--quiet",                 "--no-tags",
            "--no-prune",            "--refmap=",               "--no-write-fetch-head",
            "--no-auto-maintenance", "--recurse-submodules=no", "origin",
            spec,
        }) catch |err| return failed(err, "Could not fetch from origin. The next check will try again.");
        // Origin may have moved since ls-remote. Trust only what was fetched.
        const remote = try s.head(saved) orelse return error.git_failed;
        s.remote = remote;
        if (eq(local, remote)) return s.agree(local);

        const agreed = s.agreed;
        return switch (decide(.{
            .local_behind = try s.contains(remote, local),
            .remote_behind = try s.contains(local, remote),
            .local_kept = agreed == null or try s.contains(local, agreed.?),
            .remote_kept = agreed == null or try s.contains(remote, agreed.?),
        })) {
            .pull => s.pull(local, remote),
            .push => s.push(local),
            .diverged => conflict("Both sides have new commits. Merge or rebase the local branch."),
            .local_rewound => conflict("The local branch moved back after the last sync. Turn sync off and on to accept the commits on origin."),
            .remote_rewound => conflict("Origin moved back after the last sync. Turn sync off and on to send the local commits again."),
        };
    }

    /// Plain push: Git and origin both refuse anything but a fast-forward.
    fn push(s: *Run, local: Str) anyerror!Outcome {
        const spec = try std.mem.concat(s.db.a, u8, &.{ local, ":", s.ref });
        _ = s.exec(&.{ "push", "--quiet", "--recurse-submodules=no", "origin", spec }) catch |err| {
            const outcome = try failed(err, "The push failed. Check your access, branch protection and any pre-push hook.");
            const now = s.remoteHead() catch |again| return failed(again, "The connection to origin failed during the push. The next check will try again.");
            // The push may have landed even though the answer was lost.
            if (now != null and eq(now.?, local)) return s.agree(local);
            const moved = if (now) |oid| s.remote == null or !eq(oid, s.remote.?) else s.remote != null;
            s.remote = now;
            return if (moved) pending("Origin moved during the push. The next check will try again.") else outcome;
        };
        return s.agree(local);
    }

    fn pull(s: *Run, local: Str, remote: Str) anyerror!Outcome {
        if (try overlay.dirty(s.db, s.branch)) return pending("Origin has new commits. Export or discard the private edits on this branch to receive them.");
        const holder = line(try s.exec(&.{ "for-each-ref", "--format=%(worktreepath)", s.ref }));
        if (holder.len == 0) {
            // Git moves the ref only if it still names `local`.
            _ = s.exec(&.{ "update-ref", "-m", "grove sync", s.ref, remote, local }) catch |err| return s.unmoved(err, local);
            return s.agree(remote);
        }
        const changes = try s.exec(&.{ "status", "--porcelain=v1", "--untracked-files=no" });
        if (!eq(line(try s.exec(&.{ "rev-parse", "--symbolic-full-name", "HEAD" })), s.ref))
            return pending("Origin has new commits. Another worktree has this branch checked out, so Grove did not move it.");
        if (changes.len != 0) return pending("Origin has new commits. Commit or undo the changes in the working copy to receive them.");
        // Git normally overwrites ignored files, including local settings.
        _ = s.exec(&.{ "merge", "--quiet", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", remote }) catch |err| return s.unmoved(err, local);
        s.local = try s.head(s.ref);
        if (s.local == null or !eq(s.local.?, remote)) return pending("The local branch moved during the check. The next check will try again.");
        return s.agree(remote);
    }

    fn unmoved(s: *Run, err: anyerror, before: Str) anyerror!Outcome {
        const outcome = try failed(err, "Git refused to move the local branch. An untracked file or a lock may be in the way.");
        s.local = try s.head(s.ref);
        const moved = s.local == null or !eq(s.local.?, before);
        return if (moved) pending("The local branch moved during the check. The next check will try again.") else outcome;
    }
};

const Facts = struct { local_behind: bool, remote_behind: bool, local_kept: bool, remote_kept: bool };
const Move = enum { pull, push, diverged, local_rewound, remote_rewound };

/// `kept` means that a side still contains the last agreed commit. Without it,
/// a fast-forward would silently undo a rewind that someone made on purpose.
fn decide(f: Facts) Move {
    if (f.local_behind) return if (f.local_kept) .pull else .local_rewound;
    if (f.remote_behind) return if (f.remote_kept) .push else .remote_rewound;
    return .diverged;
}

fn line(out: Str) Str {
    return std.mem.trimEnd(u8, out, "\n");
}

/// Finds the object ID on the line for exactly `ref`. Git also lists longer names.
fn find(out: Str, separator: u8, ref: Str) ?Str {
    var rows = std.mem.splitScalar(u8, out, '\n');
    while (rows.next()) |row| {
        const at = std.mem.findScalar(u8, row, separator) orelse continue;
        if (eq(row[at + 1 ..], ref)) return row[0..at];
    }
    return null;
}

fn checkBranch(name: Str) !void {
    if (name.len == 0 or name.len > 255 or name[0] == '-' or name[name.len - 1] == '.' or eq(name, "@") or eq(name, "HEAD") or
        std.mem.find(u8, name, "..") != null or std.mem.find(u8, name, "@{") != null or
        std.mem.findAny(u8, name, " ~^:?*[\\") != null or !std.unicode.utf8ValidateSlice(name)) return error.invalid_request;
    for (name) |b| if (b < 32 or b == 127) return error.invalid_request;
    var parts = std.mem.splitScalar(u8, name, '/');
    while (parts.next()) |part| if (part.len == 0 or part[0] == '.' or std.mem.endsWith(u8, part, ".lock")) return error.invalid_request;
}

/// A newline fails here, so an origin with several addresses is refused too.
fn safeRemote(url: Str, files: bool) bool {
    if (url.len > 2048) return false;
    for (url) |b| if (b <= 32 or b >= 127 or std.mem.findScalar(u8, "\\\"'`<>?#", b) != null) return false;
    if (files and std.mem.startsWith(u8, url, "file:///")) return true;
    const scheme = "https://";
    if (!std.mem.startsWith(u8, url, scheme)) return false;
    const rest = url[scheme.len..];
    const slash = std.mem.findScalar(u8, rest, '/') orelse return false;
    const host = rest[0..slash];
    return host.len != 0 and host[0] != '-' and host[0] != ':' and std.mem.findScalar(u8, host, '@') == null and rest.len > slash + 1;
}

const t = std.testing;

test "unit: only plain HTTPS origins and exact branch names are accepted" {
    for ([_]Str{ "https://example.org/acme/hub.git", "https://example.org:8443/a" }) |url| try t.expect(safeRemote(url, false));
    for ([_]Str{ "", "http://example.org/a", "https://user:token@example.org/a", "https://user@example.org/a", "https:///a", "https://example.org", "https://example.org/", "https://-x/a", "https://example.org/a\nhttps://example.org/b", "https://example.org/a?b", "git@example.org:a/b", "ext::sh -c id", "file:///tmp/a", "--upload-pack=x" }) |url| try t.expect(!safeRemote(url, false));
    try t.expect(safeRemote("file:///tmp/a", true));
    try t.expect(!safeRemote("file://host/a", true));
    for ([_]Str{ "main", "feature/ui" }) |name| try checkBranch(name);
    for ([_]Str{ "", "-f", "HEAD", "a..b", "a:b", "*", "a/", "a.lock", "a b", "+a^" }) |name| try t.expectError(error.invalid_request, checkBranch(name));
    try t.expectEqualStrings("12", find("99\trefs/x/refs/heads/a\n12\trefs/heads/a\n", '\t', "refs/heads/a").?);
    try t.expect(find("99 refs/heads/a/b\n", ' ', "refs/heads/a") == null);
}

test "unit: only a fast-forward that respects the last agreement moves a side" {
    const all: Facts = .{ .local_behind = false, .remote_behind = false, .local_kept = true, .remote_kept = true };
    var f = all;
    try t.expectEqual(Move.diverged, decide(f));
    f.local_behind = true;
    try t.expectEqual(Move.pull, decide(f));
    f.local_kept = false;
    try t.expectEqual(Move.local_rewound, decide(f));
    f = all;
    f.remote_behind = true;
    try t.expectEqual(Move.push, decide(f));
    f.remote_kept = false;
    try t.expectEqual(Move.remote_rewound, decide(f));
}

const Fixture = struct {
    db: h.Db,
    repo: Str,

    fn expect(f: Fixture, state: Str) !void {
        try stepWith(f.db, t.io, f.repo, "main", true);
        const body = try status(f.db, "main");
        const wanted = try std.fmt.allocPrint(f.db.a, "\"state\":\"{s}\"", .{state});
        if (std.mem.find(u8, body, wanted) == null) {
            std.debug.print("wanted {s} in {s}\n", .{ state, body });
            return error.TestUnexpectedResult;
        }
    }

    fn run(f: Fixture, dir: Str, args: []const Str) !Str {
        const config = [_]Str{ "-c", "user.name=Ada", "-c", "user.email=ada@example.org", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null" };
        return line(try git.exec(f.db.a, t.io, dir, try std.mem.concat(f.db.a, Str, &.{ &config, args }), 64 << 10));
    }

    fn commit(f: Fixture, dir: Str, message: Str) !Str {
        _ = try f.run(dir, &.{ "commit", "--quiet", "--allow-empty", "-m", message });
        return f.run(dir, &.{ "rev-parse", "HEAD" });
    }
};

test "a branch publishes, pulls, waits, conflicts and recovers against a bare origin" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try init(db);

    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const relative = try std.fmt.allocPrint(a, ".zig-cache/tmp/{s}/repo", .{&tmp.sub_path});
    const made = try std.process.run(a, t.io, .{ .argv = &.{ "git", "init", "-q", "-b", "main", relative } });
    try t.expect(made.term == .exited and made.term.exited == 0);
    const top = try std.process.run(a, t.io, .{ .argv = &.{ "git", "-C", relative, "rev-parse", "--show-toplevel" } });
    const repo = line(top.stdout);
    const parent = repo[0 .. repo.len - "/repo".len];
    const f: Fixture = .{ .db = db, .repo = repo };
    _ = try f.run(parent, &.{ "init", "--quiet", "--bare", "-b", "main", "origin.git" });
    const bare = try std.mem.concat(a, u8, &.{ parent, "/origin.git" });
    const url = try std.mem.concat(a, u8, &.{ "file://", bare });
    _ = try f.run(repo, &.{ "remote", "add", "origin", url });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "repo/file", .data = "one\n" });
    _ = try f.run(repo, &.{ "add", "file" });
    const first = try f.commit(repo, "first");

    // Nothing moves until sync is on, and a file remote needs the test switch.
    try f.expect("off");
    try setEnabled(db, "main", true);
    try stepWith(db, t.io, repo, "main", false);
    try t.expect(std.mem.find(u8, try status(db, "main"), "\"state\":\"error\"") != null);
    try t.expectEqualStrings("", try f.run(bare, &.{"for-each-ref"}));
    try f.expect("synced");
    try t.expectEqualStrings(first, try f.run(bare, &.{ "rev-parse", "refs/heads/main" }));

    // A clean working copy follows origin. Tracked changes and private edits hold it.
    _ = try f.run(parent, &.{ "clone", "--quiet", url, "peer" });
    const peer = try std.mem.concat(a, u8, &.{ parent, "/peer" });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "peer/file", .data = "two\n" });
    _ = try f.run(peer, &.{ "add", "file" });
    const second = try f.commit(peer, "second");
    _ = try f.run(peer, &.{ "push", "--quiet", "origin", "main" });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "repo/file", .data = "mine\n" });
    try f.expect("pending");
    _ = try f.run(repo, &.{ "checkout", "--quiet", "--", "file" });
    try overlay.edit(db, "main", first, "file", "one\n", "private\n");
    try f.expect("pending");
    try t.expectEqualStrings(first, try f.run(repo, &.{ "rev-parse", "main" }));
    try overlay.discard(db, "main", "file");
    try f.expect("synced");
    try t.expectEqualStrings(second, try f.run(repo, &.{ "rev-parse", "main" }));
    try t.expectEqualStrings("", try f.run(repo, &.{ "status", "--porcelain" }));

    // Neither side undoes a rewind.
    _ = try f.run(repo, &.{ "reset", "--quiet", "--hard", first });
    try f.expect("conflict");
    _ = try f.run(repo, &.{ "reset", "--quiet", "--hard", second });
    _ = try f.run(bare, &.{ "update-ref", "refs/heads/main", first });
    try f.expect("conflict");
    try t.expectEqualStrings(first, try f.run(bare, &.{ "rev-parse", "refs/heads/main" }));
    _ = try f.run(bare, &.{ "update-ref", "refs/heads/main", second });
    try f.expect("synced");

    // Diverged heads both stay. An offline origin recovers on the next check.
    const theirs = try f.commit(peer, "theirs");
    _ = try f.run(peer, &.{ "push", "--quiet", "origin", "main" });
    const ours = try f.commit(repo, "ours");
    try f.expect("conflict");
    try t.expectEqualStrings(theirs, try f.run(bare, &.{ "rev-parse", "refs/heads/main" }));
    try t.expectEqualStrings(ours, try f.run(repo, &.{ "rev-parse", "main" }));
    _ = try f.run(repo, &.{ "merge", "--quiet", "--no-edit", theirs });
    try tmp.dir.rename("origin.git", tmp.dir, "away.git", t.io);
    try f.expect("error");
    try tmp.dir.rename("away.git", tmp.dir, "origin.git", t.io);
    try f.expect("synced");

    // A branch that is not checked out moves by its ref alone.
    _ = try f.run(repo, &.{ "checkout", "--quiet", "-b", "other" });
    _ = try f.run(peer, &.{ "pull", "--quiet", "--ff-only", "origin", "main" });
    const third = try f.commit(peer, "third");
    _ = try f.run(peer, &.{ "push", "--quiet", "origin", "main" });
    try f.expect("synced");
    try t.expectEqualStrings(third, try f.run(repo, &.{ "rev-parse", "main" }));

    // A deletion on origin deletes nothing here and is not undone.
    _ = try f.run(bare, &.{ "update-ref", "-d", "refs/heads/main" });
    try f.expect("conflict");
    try t.expectEqualStrings(third, try f.run(repo, &.{ "rev-parse", "main" }));
    try setEnabled(db, "main", false);
    try f.expect("off");
    try setEnabled(db, "main", true);
    try f.expect("synced");
    try t.expectEqualStrings(third, try f.run(bare, &.{ "rev-parse", "refs/heads/main" }));
}

// formal/GroveSyncCases.lean prints the fixture. Each row holds the four facts
// in field order as bits, then the move. Rows count up from 0000 to 1111.
test "unit: every decision matches the Lean model" {
    var rows = std.mem.splitScalar(u8, @embedFile("grove_sync_cases.txt"), '\n');
    for (0..16) |n| {
        const f: Facts = .{
            .local_behind = n & 8 != 0,
            .remote_behind = n & 4 != 0,
            .local_kept = n & 2 != 0,
            .remote_kept = n & 1 != 0,
        };
        const actual = try std.fmt.allocPrint(t.allocator, "{d} {d} {d} {d} {s}", .{
            @intFromBool(f.local_behind),
            @intFromBool(f.remote_behind),
            @intFromBool(f.local_kept),
            @intFromBool(f.remote_kept),
            @tagName(decide(f)),
        });
        defer t.allocator.free(actual);
        try t.expectEqualStrings(rows.next() orelse return error.MissingCase, actual);
    }
    try t.expectEqualStrings("", rows.rest());
}

test "unit: delayed sync cannot outlive a consent change or a result in the same millisecond" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    try setEnabled(db, "main", true);
    try setEnabled(db, "other", true);
    const other = try status(db, "other");
    // Exercise the upgrade with pre-existing agreements.
    try db.exec("UPDATE grove_sync SET agreed='original' WHERE branch='main'");
    const original = try status(db, "main");
    try db.exec("ALTER TABLE grove_sync DROP COLUMN generation");
    try t.expect(!try currentSchema(db));
    try init(db);
    try init(db);
    try t.expectEqualStrings(original, try status(db, "main"));

    const run: Run = .{ .db = db, .io = t.io, .repo = "", .branch = "main", .ref = "", .files = false, .agreed = "new" };
    try publish(run, 0, .{ .state = .synced, .message = "winner" }, 10);
    const winner = try status(db, "main");
    try t.expect(try db.exists("SELECT 1 FROM grove_sync WHERE branch='main' AND state='synced' AND agreed='new' AND synced=10 AND generation=1", .{}));
    for ([_]i64{ 10, 9, 11 }) |now| {
        try publish(run, 0, conflict("delayed"), now);
        try t.expectEqualStrings(winner, try status(db, "main"));
    }
    try setEnabled(db, "main", false);
    const off = try status(db, "main");
    try publish(run, 1, pending("late"), 12);
    try t.expectEqualStrings(off, try status(db, "main"));
    try setEnabled(db, "main", true);
    try setEnabled(db, "main", true);
    const reset = try status(db, "main");
    try publish(run, 1, conflict("old origin"), 13);
    try t.expectEqualStrings(reset, try status(db, "main"));
    try publish(run, 3, pending("fresh"), 8);
    try t.expect(try db.exists("SELECT 1 FROM grove_sync WHERE branch='main' AND message='fresh' AND checked=8 AND generation=4", .{}));
    try t.expectEqualStrings(other, try status(db, "other"));
}

test "all short histories of overlapping checks and consent changes match Lean" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    try setEnabled(db, "main", true);
    var lines = std.mem.tokenizeScalar(u8, @embedFile("grove_check_cases.txt"), '\n');
    var count: usize = 0;
    while (lines.next()) |row| {
        try db.exec("SAVEPOINT history");
        var fields = std.mem.tokenizeScalar(u8, row, ' ');
        const events = fields.next() orelse return error.BadTable;
        try t.expectEqual(4, events.len);
        for (events, 0..) |ev, i| {
            errdefer std.debug.print("schedule {s}, step {d}\n", .{ events, i });
            switch (ev) {
                'x', 'y' => try setEnabled(db, "main", ev == 'y'),
                'A', 'B', 'F' => {
                    const generation = if (ev == 'F') blk: {
                        const rows = try db.query("SELECT generation FROM grove_sync WHERE branch='main'", .{});
                        defer rows.deinit();
                        try t.expect(try rows.next());
                        break :blk rows.int(0);
                    } else 0;
                    const run: Run = .{
                        .db = db,
                        .io = t.io,
                        .repo = "",
                        .branch = "main",
                        .ref = "",
                        .files = false,
                        .agreed = if (ev == 'A') "1" else if (ev == 'B') "2" else "3",
                    };
                    try publish(run, generation, .{ .state = .synced, .message = "ok" }, 1);
                },
                else => return error.BadTable,
            }
            const observed = try db.one("SELECT enabled||generation||coalesce(agreed,'0') FROM grove_sync WHERE branch='main'", .{});
            try t.expectEqualStrings(fields.next() orelse return error.BadTable, observed orelse return error.MissingRow);
        }
        try t.expect(fields.next() == null);
        try db.exec("ROLLBACK TO history; RELEASE history");
        count += 1;
    }
    try t.expectEqual(625, count);
}
