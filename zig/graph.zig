//! All walks happen in the same immediate transaction as the ref update
//! or sweep. No object key from another project can enter a walk.
const std = @import("std");
const h = @import("common.zig");
const obj = @import("objects.zig");
const pack = @import("pack.zig");
const limits = @import("fs.zig").limits;
const Str = h.Str;
const Req = h.Request;

pub fn exists(r: *Req, project: Str, oid: Str) !bool {
    if (!obj.valid(oid)) return error.invalid_request;
    return r.db.exists("SELECT 1 FROM grants WHERE project=? AND oid=?", .{ project, oid });
}

pub fn ancestor(r: *Req, project: Str, ancestor_id: Str, head: Str) !bool {
    return r.db.exists(
        \\WITH RECURSIVE history(id) AS (VALUES(?) UNION
        \\ SELECT parent FROM history h JOIN parents p ON p.oid=h.id WHERE p.project=?)
        \\SELECT 1 FROM history WHERE id=? LIMIT 1
    , .{ head, project, ancestor_id });
}

pub fn bases(r: *Req, project: Str, x: Str, y: Str) ![]const Str {
    // Common history is closed under taking parents. Discarding every
    // direct parent of a common commit leaves exactly the merge bases.
    const row = try r.db.query(
        \\WITH RECURSIVE xs(id) AS (VALUES(?1) UNION
        \\ SELECT parent FROM xs h JOIN parents p ON p.oid=h.id WHERE p.project=?3),
        \\ys(id) AS (VALUES(?2) UNION SELECT parent FROM ys h JOIN parents p ON p.oid=h.id WHERE p.project=?3),
        \\shared(id) AS (SELECT id FROM xs INTERSECT SELECT id FROM ys)
        \\SELECT id FROM shared EXCEPT SELECT parent FROM parents WHERE project=?3 AND oid IN shared LIMIT 2
    , .{ x, y, project });
    defer row.deinit();
    var list: std.ArrayList(Str) = .empty;
    while (try row.next()) try list.append(r.a, try row.copy(0));
    return list.items;
}

pub fn common(r: *Req, project: Str, x: Str, y: Str) !?Str {
    const found = try bases(r, project, x, y);
    return if (found.len == 0) null else found[0];
}

const Item = struct { oid: Str, kind: obj.Kind, depth: usize };
const Mode = enum { save, mark, send };
const Walk = struct {
    r: *Req,
    project: Str,
    mode: Mode,
    allow_shallow: bool = false,
    depth: usize = 0,
    seen: std.StringHashMapUnmanaged(obj.Kind) = .empty,
    queue: std.ArrayList(Item) = .empty,
    shallow: std.ArrayList(Str) = .empty,
    output: ?*pack.Output = null,
    new: std.ArrayList(struct { oid: Str, shallow: bool }) = .empty,

    fn add(w: *Walk, oid: Str, kind: obj.Kind, depth: usize) !void {
        if (w.seen.get(oid)) |old| {
            if (old != kind) return error.invalid_object;
            return;
        }
        const max: usize = if (w.mode == .save) limits.pushObjects else 500000;
        if (w.queue.items.len >= max) return error.push_too_large;
        const key = try w.r.a.dupe(u8, oid);
        try w.seen.put(w.r.a, key, kind);
        try w.queue.append(w.r.a, .{ .oid = key, .kind = kind, .depth = depth });
    }

    fn run(w: *Walk) !void {
        const r = w.r;
        const db = r.db;
        const project = w.project;
        var missing: std.ArrayList(Str) = .empty;
        var total: usize = 0;
        var i: usize = 0;
        while (i < w.queue.items.len) : (i += 1) {
            const item = w.queue.items[i];
            const oid = item.oid;
            if (w.mode == .save and item.kind == .commit and try db.exists("SELECT 1 FROM commits WHERE project=? AND oid=?", .{ project, oid })) continue;
            var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
            defer scratch.deinit();
            const a = scratch.allocator();
            const o = obj.Object.load(a, db, project, oid, limits.fileBytes) catch |err| {
                if (err == error.object_not_found and w.mode == .save) {
                    if (missing.items.len < 100) try missing.append(r.a, oid);
                    total += 1;
                    continue;
                }
                return err;
            };
            if (o.kind != item.kind) return error.invalid_object;
            if (w.output) |out| try out.append(o);
            switch (item.kind) {
                .commit => {
                    if (w.mode == .save and w.new.items.len >= limits.pushCommits) return error.push_too_large;
                    const commit = try obj.parseCommit(a, o.data);
                    try w.add(commit.tree, .tree, 0);
                    var shallow = try db.exists("SELECT 1 FROM commits WHERE project=? AND oid=? AND shallow=1", .{ project, oid });
                    if (w.allow_shallow) for (commit.parents) |parent| {
                        if (!try exists(r, project, parent)) shallow = true;
                    };
                    if (w.depth != 0 and item.depth >= w.depth and commit.parents.len > 0) shallow = true;
                    if (w.mode == .save) try w.new.append(r.a, .{ .oid = oid, .shallow = shallow });
                    if (shallow) try w.shallow.append(r.a, oid) else for (commit.parents) |parent| {
                        try w.add(parent, .commit, item.depth + 1);
                    }
                },
                .tree => {
                    var it: obj.Tree = .{ .rest = o.data };
                    while (try it.next()) |entry| {
                        if (entry.kind() == 4) continue;
                        const child = std.fmt.bytesToHex(entry.id.*, .lower);
                        try w.add(&child, if (entry.kind() == 2) .tree else .blob, 0);
                    }
                },
                .blob => {},
                .tag => return error.invalid_object,
            }
        }
        if (total != 0) {
            try r.detail(.{ .missing = missing.items, .total = total });
            return error.objects_missing;
        }
    }
};

pub fn verify(r: *Req, project: Str, head: Str, shallow: bool) !void {
    var w: Walk = .{ .r = r, .project = project, .mode = .save, .allow_shallow = shallow };
    try w.add(head, .commit, 1);
    try w.run();
    // Publish proof rows only after the complete walk succeeds. Read each
    // verified commit again to avoid retaining every message in memory.
    for (w.new.items) |record| {
        var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer scratch.deinit();
        const a = scratch.allocator();
        const o = try obj.Object.load(a, r.db, project, record.oid, limits.commitBytes);
        const commit = try obj.parseCommit(a, o.data);
        try r.db.run("INSERT INTO commits VALUES(?,?,?,?)", .{ project, record.oid, commit.tree, record.shallow });
        if (!record.shallow) for (commit.parents) |parent| {
            try r.db.run("INSERT OR IGNORE INTO parents VALUES(?,?,?)", .{ project, record.oid, parent });
        };
    }
}

pub const Export = struct { bytes: Str, shallow: []const Str };
pub fn send(r: *Req, project: Str, want: []const Str, have: []const Str, depth: usize) !Export {
    if (want.len == 0 or want.len + have.len > limits.missingOids) return error.invalid_request;
    var output: pack.Output = .{ .a = r.a };
    var w: Walk = .{ .r = r, .project = project, .mode = .send, .depth = depth, .output = &output };
    if (depth == 0) for (have) |id| {
        if (!obj.valid(id)) return error.invalid_request;
        if (try r.db.exists("SELECT 1 FROM commits WHERE project=? AND oid=?", .{ project, id })) try w.seen.put(r.a, id, .commit);
    };
    for (want) |id| {
        if (!obj.valid(id)) return error.invalid_request;
        if (!try r.db.exists("SELECT 1 FROM commits WHERE project=? AND oid=?", .{ project, id })) return error.object_not_found;
        try w.add(id, .commit, 1);
    }
    try w.run();
    return .{ .bytes = try output.finish(), .shallow = w.shallow.items };
}

/// Mark surviving branch and trash roots. A purge also removes recent uploads
/// reached exclusively by the purged head. Shared account bytes survive until
/// the final grant disappears. The epoch and all deletions commit together.
pub fn collect(r: *Req, project: Str, purged: ?Str) !void {
    const db = r.db;
    var removed: Walk = .{ .r = r, .project = project, .mode = .mark };
    if (purged) |oid| {
        try removed.add(oid, .commit, 1);
        try removed.run();
    }
    try db.run("DELETE FROM trash WHERE project=? AND expires<=?", .{ project, r.now });
    var kept: Walk = .{ .r = r, .project = project, .mode = .mark };
    {
        const roots = try db.query("SELECT head FROM branches WHERE project=? UNION SELECT head FROM trash WHERE project=?", .{ project, project });
        defer roots.deinit();
        while (try roots.next()) try kept.add(roots.text(0), .commit, 1);
    }
    try kept.run();
    var dead: std.ArrayList(Str) = .empty;
    {
        const rows = try db.query("SELECT oid,at FROM grants WHERE project=?", .{project});
        defer rows.deinit();
        while (try rows.next()) {
            const oid = rows.text(0);
            if (kept.seen.contains(oid)) continue;
            if (removed.seen.contains(oid) or rows.int(1) <= r.now - 86400000) try dead.append(r.a, try rows.copy(0));
        }
    }
    // Drop all unsaved proofs even when a recent orphan still has a grace period.
    {
        const rows = try db.query("SELECT oid FROM commits WHERE project=?", .{project});
        defer rows.deinit();
        var stale: std.ArrayList(Str) = .empty;
        while (try rows.next()) if (!kept.seen.contains(rows.text(0))) {
            try stale.append(r.a, try rows.copy(0));
        };
        for (stale.items) |oid| try db.run("DELETE FROM commits WHERE project=? AND oid=?", .{ project, oid });
    }
    const account = project[0..std.mem.findScalar(u8, project, '/').?];
    for (dead.items) |oid| {
        try db.run("DELETE FROM grants WHERE project=? AND oid=?", .{ project, oid });
        try db.run("DELETE FROM objects WHERE account=?1 AND oid=?2 AND NOT EXISTS(SELECT 1 FROM grants WHERE account=?1 AND oid=?2)", .{ account, oid });
    }
    try db.run("DELETE FROM parts WHERE project=? AND at<=?", .{ project, r.now - 86400000 });
    try db.run("UPDATE projects SET epoch=epoch+1 WHERE id=?", .{project});
}
