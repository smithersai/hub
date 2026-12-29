//! One action boundary for the desktop, CLI, HTTP listener and paired agents.
//! No repository files contain authorization or application state.
const std = @import("std");
const c = @import("system");
const h = @import("common.zig");
const git = @import("grove_git.zig");
const state = @import("grove_state.zig");
const overlay = @import("grove_overlay.zig");
const sync = @import("grove_sync.zig");
const runs = @import("grove_runs.zig");
const meter = @import("grove_meter.zig");
const storage = @import("grove_storage.zig");
const Str = h.Str;
const eq = h.eq;
const A = h.Allocator;
const Value = h.Value;

pub const actions = [_]Str{ "state", "storage", "poll", "refresh", "tab", "branch", "open", "search", "select", "scroll", "dialog", "draft", "issue", "comment", "toggle", "chat", "edit", "discard", "export", "run_changes" };

pub fn success(a: A, data: anytype) !Str {
    return std.json.Stringify.valueAlloc(a, .{ .ok = true, .data = data }, .{});
}
pub fn failure(a: A, err: anyerror) !Str {
    return std.json.Stringify.valueAlloc(a, .{ .ok = false, .@"error" = @errorName(err) }, .{});
}

fn get(v: Value, key: Str) !Str {
    const field = v.object.get(key) orelse return error.missing_field;
    if (field != .string or std.mem.findScalar(u8, field.string, 0) != null) return error.invalid_field;
    return field.string;
}
fn number(v: Value, key: Str) !i64 {
    const n = v.object.get(key) orelse return error.missing_field;
    if (n != .integer) return error.invalid_field;
    return n.integer;
}

fn openDb(a: A, io: std.Io, repo: Str) !h.Db {
    const root = if (c.getenv("GROVE_HOME")) |p| std.mem.span(p) else try std.fmt.allocPrint(a, "{s}/.grove", .{std.mem.span(c.getenv("HOME") orelse return error.no_home)});
    if (!std.fs.path.isAbsolute(root)) return error.invalid_home;
    std.Io.Dir.createDirAbsolute(io, root, .fromMode(0o700)) catch |err| if (err != error.PathAlreadyExists) return err;
    const name = try a.dupeSentinel(u8, root, 0);
    var stat: c.struct_stat = undefined;
    if (c.lstat(name.ptr, &stat) != 0 or (stat.st_mode & 0o170000) != 0o040000 or (stat.st_mode & 0o077) != 0 or stat.st_uid != c.geteuid()) return error.home_must_be_private;
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(repo, &hash, .{});
    const db = try h.Db.openWorkspace(a, try std.fmt.allocPrint(a, "{s}/{s}.db", .{ root, std.fmt.bytesToHex(hash, .lower) }));
    errdefer db.deinit();
    if (!try db.exists("SELECT 1 FROM sqlite_master WHERE type='table' AND name='grove_meter_v1'", .{})) {
        _ = try git.root(a, io, repo);
        try db.exec("BEGIN IMMEDIATE");
        errdefer db.exec("ROLLBACK") catch {};
        try state.init(db);
        try overlay.init(db);
        try runs.init(db);
        try sync.init(db);
        try meter.init(db);
        try db.exec("CREATE TABLE IF NOT EXISTS grove_schema_v1(last_sync INTEGER NOT NULL); INSERT INTO grove_schema_v1 SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM grove_schema_v1); COMMIT");
    }
    return db;
}

fn allowed(action: Str) bool {
    for (actions) |name| if (eq(name, action)) return true;
    return false;
}
fn sameFile(req: Value, s: state.State) !void {
    const file = try get(req, "path");
    if (file.len == 0 or !eq(file, s.path)) return error.stale_selection;
}

/// A server pins both the repository and the caller's role outside of the
/// request. A null token denotes the local owner. An empty bearer never does.
pub fn dispatch(a: A, io: std.Io, raw: Str, bound_repo: ?Str, bearer: ?Str) !Str {
    if (raw.len > 2 << 20) return error.request_too_large;
    const req = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return error.invalid_json;
    if (req != .object) return error.invalid_request;
    const action = try get(req, "action");
    const requested = bound_repo orelse try get(req, "repo");
    const repo = try std.Io.Dir.cwd().realPathFileAlloc(io, requested, a);
    if (bound_repo != null and req.object.contains("repo") and !eq(try get(req, "repo"), repo)) return error.wrong_project;
    if (req.object.contains("token")) return error.use_transport_credentials;
    const human = bearer == null;
    if (!human and (bearer.?.len == 0 or !allowed(action))) return error.forbidden;
    const db = try openDb(a, io, repo);
    defer db.deinit();
    const now = @divFloor(std.Io.Timestamp.now(io, .real).toMilliseconds(), 1000);
    try db.exec("BEGIN IMMEDIATE");
    var committed = false;
    errdefer if (!committed) db.exec("ROLLBACK") catch {};
    const actor = try state.authorize(db, bearer orelse "", now);
    try state.expire(db, now);
    const ver = try state.version(db);
    if (req.object.contains("expected_version") and try number(req, "expected_version") != ver) return error.stale_version;
    if (eq(action, "poll") and try number(req, "version") == ver) {
        try db.exec("COMMIT");
        committed = true;
        return success(a, null);
    }

    if (eq(action, "storage")) {
        const branch = try db.one("SELECT branch FROM grove_ui WHERE id=1", .{}) orelse return error.storage_unavailable;
        // Never let Git walk up to a parent if this checkout disappeared.
        const top = try git.root(a, io, repo);
        const aggregate = if (git.tips(a, io, top, branch)) |view|
            meter.report(db, io, repo, view, false)
        else |_|
            storage.unavailable(null, "incomplete");
        const result = try success(a, aggregate);
        try db.exec("COMMIT");
        committed = true;
        return result;
    }
    if (eq(action, "run_changes")) {
        const archive = try runs.changes(db, try number(req, "id"));
        try db.exec("COMMIT");
        committed = true;
        return success(a, .{ .archive = archive });
    }
    if (eq(action, "run") or eq(action, "sync") or eq(action, "export") or eq(action, "sync_tick")) {
        if (eq(action, "sync_tick") and !try db.exists("SELECT 1 FROM grove_sync WHERE enabled=1", .{})) {
            try db.exec("COMMIT");
            committed = true;
            return success(a, null);
        }
        const current = try state.load(db, now);
        const target = if (req.object.contains("branch")) try get(req, "branch") else current.branch;
        if (eq(action, "export") and target.len != 0) {
            const payload = try success(a, .{ .branch = target, .changes = try overlay.exportChanges(db, target) });
            try db.exec("COMMIT");
            committed = true;
            return payload;
        }
        const view = try git.inspect(a, io, repo, target, "");
        if (eq(action, "run")) {
            const cmd = try get(req, "command");
            const location = if (req.object.contains("location")) try get(req, "location") else "local";
            if (cmd.len == 0 or cmd.len > 8192 or view.head.len == 0) return error.invalid_job;
            try db.exec("COMMIT");
            committed = true;
            const id = try runs.start(db, io, repo, view.branch, view.head, cmd, location);
            return success(a, .{ .id = id });
        }
        if (eq(action, "export")) {
            const payload = try success(a, .{ .branch = view.branch, .changes = try overlay.exportChanges(db, view.branch) });
            try db.exec("COMMIT");
            committed = true;
            return payload;
        }
        if (view.branch.len == 0) return error.detached_head;
        if (req.object.get("enabled")) |enabled| {
            if (enabled != .bool or !eq(action, "sync")) return error.invalid_request;
            try sync.setEnabled(db, view.branch, enabled.bool);
            try state.bump(db);
        }
        try db.exec("COMMIT");
        committed = true;
        const before = try sync.status(db, view.branch);
        try sync.step(db, io, repo, view.branch);
        const status = try sync.status(db, view.branch);
        if (!eq(before, status) or eq(action, "sync")) try state.bump(db);
        if (eq(action, "sync_tick")) return success(a, null);
        return success(a, .{ .branch = view.branch, .sync = try std.json.parseFromSliceLeaky(Value, a, status, .{}) });
    }

    var prior_view: ?git.View = null;
    if (!eq(action, "state") and !eq(action, "poll")) {
        var body: ?Str = null;
        const editing = eq(action, "edit");
        const opening = eq(action, "dialog") and eq(try get(req, "dialog"), "edit");
        if (editing or opening or eq(action, "discard")) {
            const s = try state.load(db, now);
            const view = try inspectView(a, io, repo, s, action, now, bound_repo == null);
            prior_view = view;
            if (!opening) try sameFile(req, s);
            if (editing) {
                if (!eq(try get(req, "head"), view.head)) return error.stale_head;
                try overlay.edit(db, view.branch, view.head, s.path, view.content orelse return error.not_text, try get(req, "body"));
            } else if (opening) {
                body = try overlay.read(db, view.branch, view.head, s.path) orelse view.content orelse return error.not_text;
            } else try overlay.discard(db, view.branch, s.path);
        }
        if (try state.apply(db, req, actor, human, now, body)) |token| {
            try db.exec("COMMIT");
            committed = true;
            return success(a, .{ .token = token, .pending = true });
        }
    }
    if (!human and eq(action, "branch")) _ = try state.authorize(db, bearer.?, now);
    const s = try state.load(db, now);
    const details = eq(s.dialog, "storage") and eq(action, "dialog");
    const view = prior_view orelse try inspectView(a, io, repo, s, if (details) "refresh" else action, now, bound_repo == null);
    const stale = try overlay.stale(db, view.branch, view.head);
    const replacement = if (stale) null else try overlay.read(db, view.branch, view.head, s.path);
    var diff: Str = "";
    var private_diff = false;
    if (eq(s.tab, "changes")) {
        diff = if (stale) "This branch moved. Your private edits are preserved. Use grove export before discarding them." else try overlay.diff(db, view.branch, view.head);
        private_diff = diff.len != 0;
        if (diff.len == 0 and view.head.len > 0) diff = try git.diff(a, io, repo, view.head);
    }
    const sync_info = try std.json.parseFromSliceLeaky(Value, a, try sync.status(db, view.branch), .{});
    const result = try success(a, .{
        .version = s.version,
        .storage = meter.report(db, io, repo, view, eq(action, "refresh") or details),
        .repo = view.repo,
        .owner = view.owner,
        .branch = view.branch,
        .branches = view.branches,
        .head = view.head,
        .message = view.message,
        .author = view.author,
        .created = view.created,
        .history = view.history,
        .path = s.path,
        .entries = view.entries,
        .content = replacement orelse view.content,
        .edited = replacement != null or (stale and try db.exists("SELECT 1 FROM grove_edits WHERE branch=? AND path=?", .{ view.branch, s.path })),
        .edits_stale = stale,
        .readme = view.readme,
        .diff = diff,
        .diff_source = if (private_diff) @as(Str, "private") else "commit",
        .kind = view.kind,
        .tab = s.tab,
        .query = s.query,
        .scroll = s.scroll,
        .dialog = s.dialog,
        .title = s.title,
        .body = s.body,
        .selected = s.selected,
        .issues = s.issues,
        .chat = s.chat,
        .agents = s.agents,
        .pairing = if (human) s.pairing else null,
        .runs = try runs.list(db),
        .sync = try get(sync_info, "state"),
        .sync_message = if (stale) @as(Str, "Private edits are based on an older commit. Export them before discarding.") else try get(sync_info, "message"),
        .actions = actions,
    });
    try db.exec("COMMIT");
    committed = true;
    return result;
}
// Retain only the last desktop view for non-Git interactions. Never use the
// cache for network clients, writes, refresh, opening files or branch changes.
// The single-entry limit also bounds memory when switching repositories.
const Cached = struct { repo: Str, branch: Str, path: Str, time: i64, view: git.View };
var guard: std.atomic.Mutex = .unlocked;
var retained: ?Str = null;
fn inspectView(a: A, io: std.Io, repo: Str, s: state.State, action: Str, now: i64, desktop: bool) !git.View {
    if (!desktop) return git.inspect(a, io, repo, s.branch, s.path);
    const local = eq(action, "scroll") or eq(action, "search") or eq(action, "draft") or eq(action, "dialog") or eq(action, "chat") or eq(action, "comment") or eq(action, "issue") or eq(action, "select") or (eq(action, "tab") and !eq(s.tab, "changes"));
    if (local and guard.tryLock()) {
        const snapshot = blk: {
            defer guard.unlock();
            break :blk if (retained) |bytes| try a.dupe(u8, bytes) else null;
        };
        if (snapshot) |bytes| {
            const cached = try std.json.parseFromSliceLeaky(Cached, a, bytes, .{});
            if (now >= cached.time and now - cached.time < 15 and eq(repo, cached.repo) and eq(s.branch, cached.branch) and eq(cached.path, s.path)) return cached.view;
        }
    }
    const view = try git.inspect(a, io, repo, s.branch, s.path);
    const bytes = try std.json.Stringify.valueAlloc(a, Cached{ .view = view, .time = now, .repo = repo, .branch = s.branch, .path = s.path }, .{});
    if (guard.tryLock()) {
        defer guard.unlock();
        const alloc = std.heap.c_allocator;
        if (retained) |prev| alloc.free(prev);
        retained = null;
        if (bytes.len <= 4 << 20) retained = try alloc.dupe(u8, bytes);
    }
    return view;
}
test {
    _ = state;
    _ = git;
    _ = overlay;
    _ = sync;
    _ = runs;
    _ = meter;
    _ = storage;
}

test "unit: only recent desktop interactions in the same view reuse a cached Git snapshot" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try state.init(db);
    var s = try state.load(db, 0);
    s.branch = "topic";
    s.path = "src";
    // Invalid repo names make any cache miss observable before Git can spawn.
    const prior = retained;
    retained = try std.json.Stringify.valueAlloc(std.heap.c_allocator, Cached{
        .repo = "",
        .branch = s.branch,
        .path = s.path,
        .time = 50,
        .view = .{ .owner = "owner", .repo = "fixture", .head = "cached" },
    }, .{});
    defer {
        std.heap.c_allocator.free(retained.?);
        retained = prior;
    }
    for ([_]Str{ "scroll", "search", "draft", "dialog", "chat", "comment", "issue", "select", "tab" }) |action| {
        for ([_]i64{ 50, 64 }) |now| try t.expectEqualStrings("cached", (try inspectView(a, t.io, "", s, action, now, true)).head);
        for ([_]i64{ 49, 65 }) |now| try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, action, now, true));
        try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, action, 50, false));
    }
    for ([_]Str{ "refresh", "branch", "open", "edit", "discard", "poll", "state" }) |action|
        try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, action, 50, true));
    try t.expectError(error.invalid_request, inspectView(a, t.io, "other", s, "draft", 50, true));
    s.tab = "changes";
    try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, "tab", 50, true));
    s.path = "Src";
    try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, "draft", 50, true));
    s.path = "src";
    s.branch = "Topic";
    try t.expectError(error.invalid_request, inspectView(a, t.io, "", s, "draft", 50, true));
}

test "unit: SQLite failures distinguish capacity and access while preserving the previous save" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.openWorkspace(a, ":memory:");
    defer db.deinit();
    try overlay.init(db);
    try meter.init(db);
    const head: [40]u8 = @splat('a');
    try overlay.edit(db, "main", &head, "file", "original", "first");
    try db.exec("PRAGMA query_only=ON");
    try t.expectError(error.storage_read_only, overlay.edit(db, "main", &head, "file", "original", "second"));
    try db.exec("PRAGMA query_only=OFF; PRAGMA max_page_count=1");
    // Force SQLITE_FULL deterministically in memory. The user's disk is untouched.
    const large = try a.alloc(u8, 512 << 10);
    @memset(large, 'z');
    try db.exec("BEGIN IMMEDIATE");
    try t.expectError(error.storage_full, overlay.edit(db, "main", &head, "file", "original", large));
    db.exec("ROLLBACK") catch {};
    try t.expectEqualStrings("first", (try overlay.read(db, "main", &head, "file")).?);
    try db.exec("PRAGMA max_page_count=2000");
    try overlay.edit(db, "main", &head, "file", "original", "recovered");
    try t.expectEqualStrings("recovered", (try overlay.read(db, "main", &head, "file")).?);
    const legacy = try h.Db.open(a, ":memory:");
    defer legacy.deinit();
    try legacy.exec("PRAGMA query_only=ON");
    try t.expectError(error.storage_unavailable, legacy.exec("CREATE TABLE t(id)"));
}
