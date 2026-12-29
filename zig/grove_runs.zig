//! Runs one command, at a person's request, against a pinned commit in a sandbox.
//! The host never executes the command and never unpacks what it leaves behind.
const std = @import("std");
const Io = std.Io;
const c = @import("system");
const h = @import("common.zig");
const git = @import("grove_git.zig");
const state = @import("grove_state.zig");
const Str = h.Str;
const eq = h.eq;

const image = "alpine:3.20";
const max_archive = 32 << 20;
const max_command = 16 << 10;
const max_log = 64 << 10;
const max_active = 4;
const kept_archives = 20;
const command_seconds = 600;
/// Covers git archive, container start and result transfer as well as the command.
const deadline_seconds = 660;

const schema =
    \\CREATE TABLE IF NOT EXISTS grove_runs(
    \\ id INTEGER PRIMARY KEY AUTOINCREMENT, branch TEXT NOT NULL, head TEXT NOT NULL,
    \\ command TEXT NOT NULL, location TEXT NOT NULL, status TEXT NOT NULL,
    \\ log TEXT NOT NULL DEFAULT '', exit_code INTEGER, archive BLOB,
    \\ created INTEGER NOT NULL, finished INTEGER);
;

/// A process that died during a run cannot record its end, so age decides.
const lost = "(status='running' AND created<(unixepoch()-900)*1000)";

pub const Run = struct {
    id: i64,
    branch: Str,
    head: Str,
    command: Str,
    location: Str,
    /// running, passed, failed (nonzero exit) or error (the sandbox did not finish).
    status: Str,
    log: Str,
    exit_code: ?i64,
    created: i64,
    finished: ?i64,
    has_changes: bool,
};

const Result = struct { code: i64, log: Str, tree: ?Str };
const Outcome = struct { status: Str = "error", code: ?i64 = null, log: Str, tree: ?Str = null };

pub fn init(db: h.Db) !void {
    try db.exec(schema);
}

/// Newest 50 runs. Archives stay in the database until changes() asks for one.
pub fn list(db: h.Db) ![]const Run {
    const rows = try db.query("SELECT id,branch,head,command,location," ++
        "CASE WHEN " ++ lost ++ " THEN 'error' ELSE status END," ++
        "CASE WHEN " ++ lost ++ " THEN 'The server stopped during this run.' ELSE log END," ++
        "exit_code,created,finished,archive IS NOT NULL FROM grove_runs ORDER BY id DESC LIMIT 50", .{});
    defer rows.deinit();
    var runs: std.ArrayList(Run) = .empty;
    while (try rows.next()) try runs.append(db.a, .{
        .id = rows.int(0),
        .branch = try rows.copy(1),
        .head = try rows.copy(2),
        .command = try rows.copy(3),
        .location = try rows.copy(4),
        .status = try rows.copy(5),
        .log = try rows.copy(6),
        .exit_code = if (rows.isNull(7)) null else rows.int(7),
        .created = rows.int(8),
        .finished = if (rows.isNull(9)) null else rows.int(9),
        .has_changes = rows.int(10) != 0,
    });
    return runs.items;
}

/// Base64 of an uncompressed tar holding the whole worktree after the command,
/// without .git. The command chose its contents: treat every path and link as hostile.
pub fn changes(db: h.Db, id: i64) !Str {
    const tree = try db.one("SELECT archive FROM grove_runs WHERE id=?", .{id}) orelse return error.object_not_found;
    return encode(db.a, tree);
}

/// Blocks until the run ends. Use a connection that no other thread shares.
/// A sandbox failure is recorded on the run. An error here is a refused request or
/// a database failure; a run whose result could not be stored later reads as lost.
pub fn start(db: h.Db, io: Io, repo: Str, branch: Str, head: Str, command: Str, location: Str) !i64 {
    if (!validHead(head) or !validText(branch, 255) or !validText(command, max_command)) return error.invalid_request;
    const cloudflare = eq(location, "cloudflare");
    if (!cloudflare and !eq(location, "local")) return error.invalid_request;

    const id = try reserve(db, branch, head, command, location);
    var job: Job = .{ .a = db.a, .io = io, .repo = repo, .head = head, .command = command, .cloudflare = cloudflare, .id = id };
    try finish(db, id, execute(&job));
    return id;
}

fn validHead(head: Str) bool {
    if (head.len != 40 and head.len != 64) return false;
    for (head) |ch| if (!std.ascii.isHex(ch)) return false;
    return true;
}

fn validText(text: Str, max: usize) bool {
    return text.len > 0 and text.len <= max and std.mem.findScalar(u8, text, 0) == null and std.unicode.utf8ValidateSlice(text);
}

fn reserve(db: h.Db, branch: Str, head: Str, command: Str, location: Str) !i64 {
    try db.exec("BEGIN IMMEDIATE");
    errdefer rollback(db);
    if (try db.exists("SELECT 1 FROM grove_runs WHERE status='running' AND NOT " ++ lost ++ " LIMIT 1 OFFSET ?", .{max_active - 1})) return error.busy;
    const id = id: {
        const rows = try db.query("INSERT INTO grove_runs(branch,head,command,location,status,created) VALUES(?,?,?,?,'running',unixepoch()*1000) RETURNING id", .{ branch, head, command, location });
        defer rows.deinit();
        if (!try rows.next()) return error.storage_unavailable;
        break :id rows.int(0);
    };
    try state.bump(db);
    try db.exec("COMMIT");
    return id;
}

fn finish(db: h.Db, id: i64, outcome: Outcome) !void {
    const tree: ?h.Blob = if (outcome.tree) |data| .{ .data = data } else null;
    try db.exec("BEGIN IMMEDIATE");
    errdefer rollback(db);
    try db.run("UPDATE grove_runs SET status=?,exit_code=?,log=?,archive=?,finished=unixepoch()*1000 WHERE id=?", .{ outcome.status, outcome.code, outcome.log, tree, id });
    // Run IDs follow submission order. A delayed completion can itself be
    // outside the window, even though its result and log must be retained.
    try db.run("UPDATE grove_runs SET archive=NULL WHERE id<=(SELECT max(id) FROM grove_runs)-? AND archive IS NOT NULL", .{kept_archives});
    try state.bump(db);
    try db.exec("COMMIT");
}

fn rollback(db: h.Db) void {
    db.exec("ROLLBACK") catch |err| std.log.err("run rollback failed: {t}", .{err});
}

/// Runs the job on its own task, so one deadline covers Git, Docker and HTTPS.
fn execute(job: *Job) Outcome {
    var group: Io.Group = .init;
    group.concurrent(job.io, Job.work, .{job}) catch |err| return .{ .log = @errorName(err) };
    var ticks: usize = 0;
    while (!job.done.load(.acquire) and ticks < deadline_seconds * 20) : (ticks += 1) {
        Io.sleep(job.io, .fromMilliseconds(50), .awake) catch break;
    }
    if (!job.done.load(.acquire)) job.expired.store(true, .release);
    group.cancel(job.io);

    const result = job.result orelse return .{
        .log = if (job.expired.load(.acquire)) std.fmt.comptimePrint("The run was cancelled or passed its {d}-second limit.", .{deadline_seconds}) else clean(job.a, job.fault, &.{}) catch "The sandbox failed.",
    };
    const killed: Str = if (result.code == 137) std.fmt.comptimePrint("\n[grove] The command was killed. Its limits are {d} seconds and 2 GiB of memory.\n", .{command_seconds}) else "";
    const missing: Str = if (result.tree == null) "\n[grove] The resulting files were not saved: they were incomplete or larger than 32 MiB.\n" else "";
    return .{
        .status = if (result.code == 0) "passed" else "failed",
        .code = result.code,
        .log = clean(job.a, result.log, &.{ killed, missing }) catch "The log could not be stored.",
        .tree = result.tree,
    };
}

/// The end of a log explains a failure. JSON strings need valid UTF-8.
fn clean(a: h.Allocator, log: Str, notes: []const Str) !Str {
    const tail = log[log.len -| max_log..];
    return std.fmt.allocPrint(a, "{f}{s}", .{ std.unicode.fmtUtf8(tail), try std.mem.concat(a, u8, notes) });
}

const Job = struct {
    a: h.Allocator,
    io: Io,
    repo: Str = "",
    head: Str = "",
    command: Str,
    cloudflare: bool = false,
    id: i64,
    result: ?Result = null,
    fault: Str = "",
    done: std.atomic.Value(bool) = .init(false),
    /// Set before cancellation, which the I/O interfaces report as a plain read or write failure.
    expired: std.atomic.Value(bool) = .init(false),

    fn work(job: *Job) void {
        defer job.done.store(true, .release);
        job.result = job.snapshot() catch |err| {
            if (job.fault.len == 0) job.fault = @errorName(err);
            return;
        };
    }

    fn fail(job: *Job, comptime text: Str, args: anytype) error{ OutOfMemory, SandboxFailed } {
        job.fault = try std.fmt.allocPrint(job.a, text, args);
        return error.SandboxFailed;
    }

    fn snapshot(job: *Job) !Result {
        const input = git.exec(job.a, job.io, job.repo, &.{ "archive", "--format=tar", job.head }, max_archive) catch |err|
            return job.fail("Git could not archive {s} within 32 MiB: {t}", .{ job.head, err });
        if (job.cloudflare) return job.cloud(input);
        return job.local(input);
    }

    /// $1 command, $2 seconds, $3 log bytes. Stdout carries "code size\n", the log, then the tar.
    /// Killing every other process first keeps the files still while tar reads them.
    /// A failed tar gets a stray suffix, which breaks the block size complete() checks.
    const entry =
        \\tar -xf - -C /work 2>/run/extract || { head -c 4096 /run/extract >&2; exit 90; }
        \\cd /work || exit 90
        \\timeout -s KILL "$2" sh -c "$1" </dev/null >/run/log 2>&1
        \\code=$?
        \\kill -KILL -1 2>/dev/null
        \\size=$(stat -c %s /run/log 2>/dev/null) || size=0
        \\[ "$size" -le "$3" ] || size=$3
        \\rm -rf /work/.git 2>/dev/null
        \\chmod -R u+rwX /work 2>/dev/null
        \\printf '%03d %08d\n' "$code" "$size"
        \\[ "$size" -eq 0 ] || tail -c "$size" /run/log
        \\tar -cf - -C /work . 2>/dev/null || printf incomplete
    ;

    fn local(job: *Job, input: Str) !Result {
        const a = job.a;
        const io = job.io;
        const name = try std.fmt.allocPrint(a, "grove-run-{d}-{d}", .{ job.id, Io.Timestamp.now(io, .real).toMilliseconds() });
        const argv = [_]Str{
            "docker",                                                 "run",
            "--rm",                                                   "--interactive",
            "--sig-proxy=false",                                      "--pull=never",
            "--log-driver=none",                                      "--network=none",
            "--read-only",                                            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",                       "--user=65534:65534",
            "--cpus=2",                                               "--memory=2g",
            "--memory-swap=2g",                                       "--pids-limit=256",
            "--tmpfs=/work:rw,exec,nosuid,nodev,size=512m,mode=1777", "--tmpfs=/tmp:rw,exec,nosuid,nodev,size=256m,mode=1777",
            "--tmpfs=/run:rw,noexec,nosuid,nodev,size=64m,mode=1777", "--env=HOME=/tmp",
            "--name",                                                 name,
            "--entrypoint=/bin/sh",                                   image,
            "-c",                                                     entry,
            "grove",                                                  job.command,
            std.fmt.comptimePrint("{d}", .{command_seconds}),         std.fmt.comptimePrint("{d}", .{max_log}),
        };
        var child = std.process.spawn(io, .{ .argv = &argv, .stdin = .pipe, .stdout = .pipe, .stderr = .pipe }) catch |err|
            return job.fail("Docker could not start: {t}. Install Docker and put it on PATH.", .{err});
        defer child.kill(io);
        // Runs before kill: Docker's client can outlive a signal while its container runs.
        errdefer remove(io, name);

        // The container reads all of stdin before it writes. If Docker refuses
        // the run, this write fails and stderr below holds the reason.
        feed(io, child.stdin.?, input) catch {};
        child.stdin.?.close(io);
        child.stdin = null;
        if (job.expired.load(.acquire)) return error.Canceled;

        var buf: [8192]u8 = undefined;
        var out = child.stdout.?.readerStreaming(io, &buf);
        const header = parseHeader(out.interface.takeArray(13) catch {
            if (job.expired.load(.acquire)) return error.Canceled;
            var err_buf: [1024]u8 = undefined;
            var err_out = child.stderr.?.readerStreaming(io, &err_buf);
            const reason: Str = err_out.interface.allocRemaining(a, .limited(16 << 10)) catch "";
            return job.fail("Docker did not run the command. {s}", .{std.mem.trim(u8, reason, " \r\n")});
        }) catch return job.fail("The sandbox returned an invalid result.", .{});
        const log = try out.interface.readAlloc(a, header.log);
        const tree: ?Str = out.interface.allocRemaining(a, .limited(max_archive)) catch |err| switch (err) {
            error.StreamTooLong => too_large: {
                _ = try out.interface.discardRemaining();
                break :too_large null;
            },
            else => return err,
        };
        _ = try child.wait(io);
        return .{ .code = header.code, .log = log, .tree = complete(tree) };
    }

    /// Only the server's environment selects the origin. Redirects never receive the token.
    fn cloud(job: *Job, input: Str) !Result {
        const a = job.a;
        const url = env("GROVE_SANDBOX_URL") orelse return job.fail("Cloudflare runs need GROVE_SANDBOX_URL on the server.", .{});
        const token = env("GROVE_SANDBOX_TOKEN") orelse return job.fail("Cloudflare runs need GROVE_SANDBOX_TOKEN on the server.", .{});
        const uri = sandboxUri(url) catch return job.fail("GROVE_SANDBOX_URL must be an HTTPS URL without credentials, a query or a fragment.", .{});
        if (std.mem.findAny(u8, token, "\r\n") != null) return job.fail("GROVE_SANDBOX_TOKEN contains a line break.", .{});

        const body = try std.json.Stringify.valueAlloc(a, .{ .archive = try encode(a, input), .command = job.command }, .{});
        var client: std.http.Client = .{ .allocator = std.heap.c_allocator, .io = job.io };
        defer client.deinit();
        var request = try client.request(.POST, uri, .{
            .redirect_behavior = .not_allowed,
            .keep_alive = false,
            .headers = .{ .accept_encoding = .omit },
            .extra_headers = &.{
                .{ .name = "authorization", .value = try std.fmt.allocPrint(a, "Bearer {s}", .{token}) },
                .{ .name = "content-type", .value = "application/json" },
            },
        });
        defer request.deinit();
        try request.sendBodyComplete(body);
        var response = try request.receiveHead(&.{});
        switch (response.head.status) {
            .ok => {},
            .unauthorized, .forbidden => return job.fail("The Cloudflare sandbox rejected GROVE_SANDBOX_TOKEN.", .{}),
            else => return job.fail("The Cloudflare sandbox refused the run.", .{}),
        }
        if (response.head.content_encoding != .identity) return job.fail("The Cloudflare sandbox returned an invalid result.", .{});
        var transfer: [8192]u8 = undefined;
        const max_response = max_archive / 3 * 4 + (4 << 20);
        const bytes = try response.reader(&transfer).allocRemaining(a, .limited(max_response));
        return parseCloud(a, bytes) catch return job.fail("The Cloudflare sandbox returned an invalid result.", .{});
    }
};

fn feed(io: Io, file: Io.File, input: Str) !void {
    var buf: [8192]u8 = undefined;
    var out = file.writerStreaming(io, &buf);
    try out.interface.writeAll(input);
    try out.interface.flush();
}

fn remove(io: Io, name: Str) void {
    const a = std.heap.c_allocator;
    const result = std.process.run(a, io, .{
        .argv = &.{ "docker", "rm", "--force", name },
        .stdout_limit = .limited(4096),
        .stderr_limit = .limited(4096),
        .timeout = .{ .duration = .{ .raw = .fromSeconds(20), .clock = .awake } },
    }) catch |err| {
        std.log.err("could not remove container {s}: {t}", .{ name, err });
        return;
    };
    a.free(result.stdout);
    a.free(result.stderr);
}

fn parseHeader(bytes: Str) !struct { code: i64, log: usize } {
    if (bytes.len != 13 or bytes[3] != ' ' or bytes[12] != '\n') return error.invalid_request;
    const code = try std.fmt.parseUnsigned(u8, bytes[0..3], 10);
    const log = try std.fmt.parseUnsigned(usize, bytes[4..12], 10);
    if (log > max_log) return error.invalid_request;
    return .{ .code = code, .log = log };
}

fn parseCloud(a: h.Allocator, bytes: Str) !Result {
    const Answer = struct { exit_code: u8, log: Str, archive: Str };
    const answer = try std.json.parseFromSliceLeaky(Answer, a, bytes, .{ .ignore_unknown_fields = true });
    const decoder = std.base64.standard.Decoder;
    const size = try decoder.calcSizeForSlice(answer.archive);
    if (size > max_archive) return .{ .code = answer.exit_code, .log = answer.log, .tree = null };
    const tree = try a.alloc(u8, size);
    try decoder.decode(tree, answer.archive);
    return .{ .code = answer.exit_code, .log = answer.log, .tree = complete(tree) };
}

/// A tar ends with two zero blocks. A cut-off tar would read as deleted files.
fn complete(tree: ?Str) ?Str {
    const tar = tree orelse return null;
    if (tar.len < 1024 or tar.len % 512 != 0) return null;
    for (tar[tar.len - 1024 ..]) |byte| if (byte != 0) return null;
    return tar;
}

fn encode(a: h.Allocator, bytes: Str) !Str {
    const encoder = std.base64.standard.Encoder;
    return encoder.encode(try a.alloc(u8, encoder.calcSize(bytes.len)), bytes);
}

fn env(name: [:0]const u8) ?Str {
    const value = c.getenv(name.ptr);
    if (value == null) return null;
    const text = std.mem.span(value);
    return if (text.len == 0) null else text;
}

fn sandboxUri(url: Str) !std.Uri {
    const uri = try std.Uri.parse(url);
    if (!eq(uri.scheme, "https") or uri.host == null or uri.user != null or uri.password != null or uri.query != null or uri.fragment != null) return error.invalid_request;
    return uri;
}

test "unit: requests pin a commit and bound their text" {
    try std.testing.expect(validHead("4eaceef44eaceef44eaceef44eaceef44eaceef4"));
    try std.testing.expect(!validHead("--output=/tmp/x"));
    try std.testing.expect(!validHead("main"));
    try std.testing.expect(!validText("", 8));
    try std.testing.expect(!validText("a\x00b", 8));
    try std.testing.expect(!validText("123456789", 8));
}

test "unit: list omits archives and reports lost runs" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    try init(db);
    const sql = "INSERT INTO grove_runs(branch,head,command,location,status,archive,created) VALUES('main','h','true','local',?,?,unixepoch()*1000-?)";
    try db.run(sql, .{ "running", null, 0 });
    try db.run(sql, .{ "running", null, 1000000 });
    try db.run(sql, .{ "passed", h.Blob{ .data = "tar" }, 1000000 });
    const runs = try list(db);
    try std.testing.expectEqual(3, runs.len);
    try std.testing.expectEqualStrings("passed", runs[0].status);
    try std.testing.expect(runs[0].has_changes);
    try std.testing.expectEqualStrings("error", runs[1].status);
    try std.testing.expectEqualStrings("running", runs[2].status);
    try std.testing.expectEqualStrings("dGFy", try changes(db, 3));
    try std.testing.expectError(error.object_not_found, changes(db, 1));
    try std.testing.expectError(error.object_not_found, changes(db, 99));
}

test "unit: sandbox results are checked before use" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const header = try parseHeader("007 00000042\n");
    try std.testing.expectEqual(7, header.code);
    try std.testing.expectEqual(42, header.log);
    try std.testing.expectError(error.invalid_request, parseHeader("000 99999999\n"));
    try std.testing.expectError(error.invalid_request, parseHeader("not a header\n"[0..12]));

    const empty: [1024]u8 = @splat(0);
    try std.testing.expect(complete(&empty) != null);
    try std.testing.expect(complete(empty[0..512]) == null);
    try std.testing.expect(complete(empty[0..1023]) == null);

    const body = try std.json.Stringify.valueAlloc(a, .{ .exit_code = 1, .log = "no", .archive = try encode(a, &empty) }, .{});
    const result = try parseCloud(a, body);
    try std.testing.expectEqual(1, result.code);
    try std.testing.expectEqualSlices(u8, &empty, result.tree.?);
    try std.testing.expect(std.unicode.utf8ValidateSlice(try clean(a, "bad \xff byte", &.{})));
}

test "unit: the sandbox token goes only to an HTTPS origin" {
    _ = try sandboxUri("https://sandbox.example.org/run");
    for ([_]Str{ "http://sandbox.example.org", "https://user:pw@example.org", "https://example.org?x=1", "https://example.org#x" }) |url| {
        try std.testing.expectError(error.invalid_request, sandboxUri(url));
    }
}

// Opt in with GROVE_TEST_DOCKER=1. Needs a running Docker with the image loaded.
test "Docker returns the exit code, log and changed files without a network" {
    if (env("GROVE_TEST_DOCKER") == null) return error.SkipZigTest;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var tar: [2048]u8 = @splat(0);
    @memcpy(tar[0..5], "a.txt");
    @memcpy(tar[100..107], "0000644");
    @memcpy(tar[108..115], "0000000");
    @memcpy(tar[116..123], "0000000");
    @memcpy(tar[124..135], "00000000006");
    @memcpy(tar[136..147], "00000000000");
    @memset(tar[148..156], ' ');
    tar[156] = '0';
    @memcpy(tar[257..265], "ustar\x0000");
    var sum: u32 = 0;
    for (tar[0..512]) |byte| sum += byte;
    _ = try std.fmt.bufPrint(tar[148..156], "{o:0>6}\x00 ", .{sum});
    @memcpy(tar[512..518], "hello\n");

    var job: Job = .{ .a = arena.allocator(), .io = std.testing.io, .id = 0, .command = "cat a.txt; ip route | wc -l; echo new > b.txt; mkdir .git; exit 7" };
    const result = job.local(&tar) catch |err| {
        std.debug.print("{s}\n", .{job.fault});
        return err;
    };
    try std.testing.expectEqual(7, result.code);
    try std.testing.expectEqualStrings("hello\n0\n", result.log);
    try std.testing.expect(std.mem.find(u8, result.tree.?, "./b.txt") != null);
    try std.testing.expect(std.mem.find(u8, result.tree.?, ".git") == null);
}

test "unit: a late sandbox result cannot resurrect an archive outside the retention window" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try state.init(db);
    try init(db);
    const first = try reserve(db, "main", "head", "first", "local");
    const passed: Outcome = .{ .status = "passed", .code = 0, .log = "done", .tree = "abc" };
    var last = first;
    for (0..kept_archives) |_| {
        last = try reserve(db, "main", "head", "later", "local");
        try finish(db, last, passed);
    }
    try finish(db, first, passed);
    try t.expectError(error.object_not_found, changes(db, first));
    for (0..kept_archives) |i| try t.expectEqualStrings("YWJj", try changes(db, last - @as(i64, @intCast(i))));
    const runs = try list(db);
    try t.expectEqualStrings("done", runs[kept_archives].log);
    try t.expect(!runs[kept_archives].has_changes);
}

test "unit: refusing a fifth run is atomic and an expired slot can be reused" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try state.init(db);
    try init(db);
    for (0..4) |_| _ = try reserve(db, "main", "h", "work", "local");
    const before = try state.version(db);
    try t.expectError(error.busy, reserve(db, "main", "h", "blocked", "local"));
    try t.expectEqual(before, try state.version(db));
    try t.expectEqual(4, (try list(db)).len);
    try db.exec("UPDATE grove_runs SET created=0 WHERE id=1");
    const next = try reserve(db, "main", "h", "ok", "local");
    try t.expectEqual(5, next);
    try t.expectEqual(before + 1, try state.version(db));
    try t.expectError(error.busy, reserve(db, "main", "h", "blocked", "local"));
}

test "unit: a failed publication rolls back run status, log, archive and version together" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try state.init(db);
    try init(db);
    const id = try reserve(db, "main", "h", "work", "local");
    const before = try state.version(db);
    const failed: Outcome = .{ .status = "failed", .code = 9, .log = "failure", .tree = "tar" };
    try db.exec("CREATE TEMP TRIGGER stop BEFORE UPDATE OF version ON grove_ui BEGIN SELECT RAISE(ABORT,'stop'); END;");
    try t.expectError(error.storage_unavailable, finish(db, id, failed));
    const run = (try list(db))[0];
    try t.expectEqualStrings("running", run.status);
    try t.expectEqualStrings("", run.log);
    try t.expect(run.finished == null and run.exit_code == null and !run.has_changes);
    try t.expectEqual(before, try state.version(db));
    try db.exec("DROP TRIGGER stop");
    try finish(db, id, failed);
    try t.expectEqual(before + 1, try state.version(db));
    const done = (try list(db))[0];
    try t.expectEqual(9, done.exit_code.?);
    try t.expectEqualStrings("failure", done.log);
    try t.expectEqualStrings("dGFy", try changes(db, id));
}

test "unit: identical sandbox exit codes and logs survive both result formats" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const tar: [1024]u8 = @splat(0);
    const archive = try encode(a, &tar);
    const msg = "葉\n";
    for (0..256) |code| {
        const frame = try std.fmt.allocPrint(a, "{d:0>3} {d:0>8}\n", .{ code, msg.len });
        const local = try parseHeader(frame);
        const cloud = try parseCloud(a, try std.json.Stringify.valueAlloc(a, .{ .exit_code = code, .log = msg, .archive = archive }, .{}));
        try t.expectEqual(local.code, cloud.code);
        try t.expectEqual(local.log, cloud.log.len);
        try t.expectEqualStrings(msg, cloud.log);
        try t.expectEqualSlices(u8, &tar, cloud.tree.?);
    }
    try t.expectEqual(max_log, (try parseHeader("255 00065536\n")).log);
    try t.expectError(error.invalid_request, parseHeader("255 00065537\n"));
}
