//! Operation counts on the production SQL paths. No elapsed-time thresholds.
const std = @import("std");
const t = std.testing;
const h = @import("common.zig");
const c = @import("system");
const state = @import("grove_state.zig");
const overlay = @import("grove_overlay.zig");

const Work = struct {
    queries: usize = 0,
    instructions: usize = 0,
    sorts: usize = 0,
    scans: usize = 0,

    fn trace(_: c_uint, ctx: ?*anyopaque, raw: ?*anyopaque, _: ?*anyopaque) callconv(.c) c_int {
        const self: *Work = @ptrCast(@alignCast(ctx.?));
        const stmt: *c.sqlite3_stmt = @ptrCast(@alignCast(raw.?));
        self.queries += 1;
        self.instructions += @intCast(c.sqlite3_stmt_status(stmt, c.SQLITE_STMTSTATUS_VM_STEP, 0));
        self.sorts += @intCast(c.sqlite3_stmt_status(stmt, c.SQLITE_STMTSTATUS_SORT, 0));
        self.scans += @intCast(c.sqlite3_stmt_status(stmt, c.SQLITE_STMTSTATUS_FULLSCAN_STEP, 0));
        return 0;
    }

    fn start(w: *Work, db: h.Db) !void {
        try t.expectEqual(c.SQLITE_OK, c.sqlite3_trace_v2(db.conn, c.SQLITE_TRACE_PROFILE, trace, w));
    }

    fn stop(w: Work, db: h.Db, workload: []const u8, size: usize) !void {
        try t.expectEqual(c.SQLITE_OK, c.sqlite3_trace_v2(db.conn, 0, null, null));
        if (c.getenv("GROVE_BENCH_LOG") != null)
            std.debug.print("grove-cost {s} n={d} queries={d} vm_steps={d} sorts={d} scans={d}\n", .{ workload, size, w.queries, w.instructions, w.sorts, w.scans });
        try t.expect(w.queries > 0 and w.instructions > 0);
    }
};

test "work budget: discussion snapshots take a fixed number of statements and linear work" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try state.init(db);
    var inserted: usize = 0;
    for ([_]usize{ 0, 1, 64, 512 }) |n| {
        while (inserted < n) : (inserted += 1) {
            const id = inserted + 1;
            try db.run("INSERT INTO grove_issues(id,title,body,author,created) VALUES(?, 'T', '', 'A', 0)", .{id});
            for (0..3) |j| try db.run("INSERT INTO grove_messages(issue,author,body,created) VALUES(?, 'A', ?, ?)", .{ id, "reply", 3 * id + j });
        }
        var w: Work = .{};
        try w.start(db);
        const s = try state.load(db, 0);
        try w.stop(db, "issues", n);
        try t.expectEqual(n, s.issues.len);
        for (s.issues, 0..) |issue, i| {
            try t.expectEqual(@as(i64, @intCast(n - i)), issue.id);
            try t.expectEqual(3, issue.comments.len);
            for (issue.comments, 0..) |comment, j| try t.expectEqual(@as(i64, @intCast(3 * (n - i) + j)), comment.created);
        }
        try t.expect(w.queries <= 6);
        try t.expect(w.instructions <= 300 + 120 * n);
        try t.expect(w.scans <= 4 * n);
    }
}

test "work budget: a small branch export does not scan other branches" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try overlay.init(db);
    const base = "cccccccccccccccccccccccccccccccccccccccc";
    try overlay.edit(db, "main", base, "leaf", "old", "new");
    var first: usize = 0;
    for ([_]usize{ 0, 4096 }) |size| {
        if (size != 0) try db.exec(
            \\WITH RECURSIVE ids(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ids WHERE n<4095)
            \\INSERT INTO grove_edits(branch,path,base,original,body)
            \\SELECT 'other-'||(n/128),'f'||n,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',X'61',X'62' FROM ids
        );
        var w: Work = .{};
        try w.start(db);
        const changes = try overlay.exportChanges(db, "main");
        const value = try overlay.read(db, "main", base, "leaf");
        const stale = try overlay.stale(db, "main", base);
        try w.stop(db, "unrelated-edits", size);
        try t.expect(!stale);
        try t.expectEqual(1, changes.len);
        try t.expectEqualStrings("new", value.?);
        try t.expectEqualStrings("new", changes[0].body);
        try t.expectEqual(3, w.queries);
        try t.expectEqual(0, w.scans + w.sorts);
        if (size == 0) first = w.instructions else try t.expect(w.instructions <= first + 10);
    }
}

test "work budget: run history reads only the latest page and keeps archives off the application heap" {
    const runs = @import("grove_runs.zig");
    const db = try h.Db.open(t.allocator, ":memory:");
    defer db.deinit();
    try runs.init(db);
    for ([_]usize{ 50, 4096 }) |n| {
        try db.run(
            \\WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
            \\INSERT OR REPLACE INTO grove_runs(id,branch,head,command,location,status,log,exit_code,created,archive)
            \\SELECT n,'a','h','test','local','passed','ok',0,n,CASE WHEN n>? THEN zeroblob(1048576) END FROM ids
        , .{ n, n - 4 });
        var buffer: [128 << 10]u8 = undefined;
        var scratch = std.heap.FixedBufferAllocator.init(&buffer);
        var w: Work = .{};
        try w.start(db);
        const page = try runs.list(.{ .conn = db.conn, .a = scratch.allocator() });
        try w.stop(db, "recent-runs", n);
        try t.expectEqual(50, page.len);
        for (page, 0..) |run, i| {
            try t.expectEqual(@as(i64, @intCast(n - i)), run.id);
            try t.expectEqual(i < 4, run.has_changes);
            try t.expectEqualStrings("ok", run.log);
        }
        try t.expectEqual(1, w.queries);
        try t.expectEqual(0, w.sorts);
        try t.expect(w.scans <= 50);
        try t.expect(w.instructions <= 3000);
    }
}
