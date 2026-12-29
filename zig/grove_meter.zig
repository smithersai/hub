//! A checkout owns one small aggregate. Its key covers every branch and tip.
//! Edits invalidate it in their own transaction, even from another client.
const std = @import("std");
const h = @import("common.zig");
const git = @import("grove_git.zig");
const storage = @import("grove_storage.zig");
const Str = h.Str;

pub fn init(db: h.Db) !void {
    try db.exec(
        \\CREATE TABLE IF NOT EXISTS grove_meter_v1(
        \\  id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL, report TEXT NOT NULL
        \\) STRICT;
        \\CREATE TRIGGER IF NOT EXISTS grove_meter_insert AFTER INSERT ON grove_edits
        \\BEGIN DELETE FROM grove_meter_v1; END;
        \\CREATE TRIGGER IF NOT EXISTS grove_meter_update AFTER UPDATE ON grove_edits
        \\BEGIN DELETE FROM grove_meter_v1; END;
        \\CREATE TRIGGER IF NOT EXISTS grove_meter_delete AFTER DELETE ON grove_edits
        \\BEGIN DELETE FROM grove_meter_v1; END;
    );
}

fn key(view: git.View) [64]u8 {
    var hash = std.crypto.hash.sha2.Sha256.init(.{});
    for (view.branches, view.heads) |name, oid| {
        hash.update(name);
        hash.update("\x00");
        hash.update(oid);
        hash.update("\x00");
    }
    if (view.branch.len == 0) hash.update(view.head);
    return std.fmt.bytesToHex(hash.finalResult(), .lower);
}

/// Called inside the transaction that supplied the rest of the snapshot.
/// Never persist a failed read or let a missing object block a private save.
pub fn report(db: h.Db, io: std.Io, repo: Str, view: git.View, refresh: bool) storage.Summary {
    const count = view.branches.len + @as(usize, @intFromBool(view.branch.len == 0 and view.head.len > 0));
    if (view.truncated) return storage.unavailable(null, "limit");
    if (view.heads.len != view.branches.len) return storage.unavailable(null, "incomplete");
    const fingerprint = key(view);
    if (!refresh) {
        if (db.one("SELECT report FROM grove_meter_v1 WHERE fingerprint=?", .{@as(Str, &fingerprint)}) catch null) |raw| {
            if (std.json.parseFromSliceLeaky(storage.Summary, db.a, raw, .{})) |value| return value else |_| {}
        }
    }
    const measured = storage.measure(db, io, repo, view) catch storage.unavailable(count, "incomplete");
    if (h.eq(measured.status, "ready")) {
        const raw = std.json.Stringify.valueAlloc(db.a, measured, .{}) catch return measured;
        db.run("INSERT OR REPLACE INTO grove_meter_v1 VALUES(1,?,?)", .{ @as(Str, &fingerprint), raw }) catch {};
    } else if (refresh) {
        db.exec("DELETE FROM grove_meter_v1") catch {};
    }
    return measured;
}

test "unit: meter keys include names and inactive tips but ignore active branch selection" {
    const t = std.testing;
    var view: git.View = .{ .owner = "", .repo = "", .branch = "a", .branches = &.{ "a", "b" }, .heads = &.{ "1", "2" }, .head = "1" };
    const original = key(view);
    view.branch = "b";
    view.head = "2";
    try t.expectEqual(original, key(view));
    view.heads = &.{ "3", "2" };
    try t.expect(!std.mem.eql(u8, &original, &key(view)));
    view.heads = &.{ "1", "2" };
    view.branches = &.{ "A", "b" };
    try t.expect(!std.mem.eql(u8, &original, &key(view)));
    view.branches = &.{ "a", "b" };
    view.branch = "";
    try t.expect(!std.mem.eql(u8, &original, &key(view)));
}

test "unit: inserting, replacing and reverting edits invalidate the snapshot atomically" {
    const t = std.testing;
    const overlay = @import("grove_overlay.zig");
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try overlay.init(db);
    try init(db);
    try init(db);
    const base: [40]u8 = @splat('a');
    for ([_]Str{ "new", "replacement", "old" }) |value| {
        try db.exec("INSERT OR REPLACE INTO grove_meter_v1 VALUES(1,'key','{}'); SAVEPOINT draft");
        try overlay.edit(db, "main", &base, "a", "old", value);
        try t.expect(!try db.exists("SELECT 1 FROM grove_meter_v1", .{}));
        try db.exec("ROLLBACK TO draft; RELEASE draft");
        try t.expect(try db.exists("SELECT 1 FROM grove_meter_v1", .{}));
        try overlay.edit(db, "main", &base, "a", "old", value);
        try t.expect(!try db.exists("SELECT 1 FROM grove_meter_v1", .{}));
    }
}
