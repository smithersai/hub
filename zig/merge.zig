//! Three-way, whole-file updates. Split each name into a file and a
//! directory before resolving it so a file/folder clash cannot hide another
//! conflict lower in the tree. The caller owns the transaction.
const std = @import("std");
const h = @import("common.zig");
const obj = @import("objects.zig");
const graph = @import("graph.zig");
const fs = @import("fs.zig");
const S = h.Str;
const Entry = obj.Entry;
const Triple = [3]?Entry;
const fmt = std.fmt.allocPrint;
const Side = struct { kind: S, mode: u32, oid: S };
const Conflict = struct { path: S, reason: S, base: ?Side, ours: ?Side, theirs: ?Side };
const Decision = union(enum) { keep: ?Entry, conflict: S };

fn same(x: ?Entry, y: ?Entry) bool {
    if (x == null or y == null) return x == null and y == null;
    return x.?.mode == y.?.mode and h.eq(x.?.id, y.?.id);
}

fn choose(group: Triple, folder: bool) Decision {
    var selected: Triple = .{ null, null, null };
    for (group, 0..) |e, i| if (e != null and (e.?.kind() == 2) == folder) {
        selected[i] = e;
    };
    const base, const ours, const theirs = selected;
    if (same(ours, theirs) or same(theirs, base)) return .{ .keep = ours };
    if (same(ours, base)) return .{ .keep = theirs };
    if (ours == null) return .{ .conflict = "deleted_by_us" };
    if (theirs == null) return .{ .conflict = "deleted_by_them" };
    if (ours.?.kind() != theirs.?.kind()) return .{ .conflict = "type_changed" };
    return .{ .conflict = if (base == null) "both_added" else "both_modified" };
}

fn less(_: void, x: Entry, y: Entry) bool {
    return x.less(y);
}

const Context = struct {
    r: *h.Request,
    project: S,
    dry: bool,
    visited: usize = 0,
    loaded: usize = 0,
    count: usize = 0,
    bytes: usize = 0,
    conflicts: std.ArrayList(Conflict) = .empty,

    fn side(ctx: *Context, entry: ?Entry) !?Side {
        const e = entry orelse return null;
        const kind: S = switch (e.kind()) {
            1 => "file",
            2 => "directory",
            3 => "symlink",
            else => "submodule",
        };
        return .{ .kind = kind, .mode = e.mode, .oid = try obj.hex(ctx.r.a, e.id) };
    }

    fn conflict(ctx: *Context, path: S, reason: S, triple: Triple) !void {
        ctx.count += 1;
        ctx.bytes += path.len * 6 + 512;
        if (ctx.conflicts.items.len == 1000 or ctx.bytes > fs.limits.pageBytes) return;
        try ctx.conflicts.append(ctx.r.a, .{
            .path = path,
            .reason = reason,
            .base = try ctx.side(triple[0]),
            .ours = try ctx.side(triple[1]),
            .theirs = try ctx.side(triple[2]),
        });
    }

    fn tree(ctx: *Context, ids: [3]?S, prefix: S, depth: usize) anyerror!?*const [20]u8 {
        if (depth > 128) return error.push_too_large;
        const before = ctx.count;
        const a = ctx.r.a;
        var all = std.StringHashMap(Triple).init(a);
        for (ids, 0..) |id, i| {
            const oid = id orelse continue;
            const o = try obj.Object.load(a, ctx.r.db, ctx.project, oid, fs.limits.treeBytes);
            if (o.kind != .tree) return error.invalid_object;
            ctx.loaded += o.data.len;
            if (ctx.loaded > fs.limits.deltaPackInflatedBytes) return error.push_too_large;
            var iter: obj.Tree = .{ .rest = o.data };
            while (try iter.next()) |item| {
                ctx.visited += 1;
                if (ctx.visited > fs.limits.pushObjects) return error.push_too_large;
                const slot = try all.getOrPut(item.name);
                if (!slot.found_existing) slot.value_ptr.* = .{ null, null, null };
                slot.value_ptr[i] = item;
            }
        }
        var merged: std.ArrayList(Entry) = .empty;
        var it = all.iterator();
        while (it.next()) |row| {
            const name = row.key_ptr.*;
            const triple = row.value_ptr.*;
            if (prefix.len + name.len > 65535) return error.unsupported_path;
            const file = choose(triple, false);
            const dir = choose(triple, true);
            var child: ?Entry = null;
            const start = ctx.count;
            if (dir == .keep) {
                child = dir.keep;
            } else {
                var folders: [3]?S = .{ null, null, null };
                for (triple, 0..) |entry, i| if (entry != null and entry.?.kind() == 2) {
                    folders[i] = try obj.hex(a, entry.?.id);
                };
                const subdir = try fmt(a, "{s}{s}/", .{ prefix, name });
                ctx.loaded += subdir.len;
                if (ctx.loaded > fs.limits.deltaPackInflatedBytes) return error.push_too_large;
                if (try ctx.tree(folders, subdir, depth + 1)) |id| child = .{ .mode = 0o040000, .id = id, .name = name };
            }
            const clash = file == .keep and file.keep != null and (child != null or ctx.count > start);
            if (file == .conflict or clash) {
                const reason = if (file == .conflict) file.conflict else "type_changed";
                if (ctx.bytes < fs.limits.pageBytes) {
                    try ctx.conflict(try fmt(a, "{s}{s}", .{ prefix, name }), reason, triple);
                } else ctx.count += 1;
            } else if (file.keep orelse child) |item| try merged.append(a, item);
        }
        if (ctx.count != before or (depth != 0 and merged.items.len == 0)) return null;
        std.mem.sort(Entry, merged.items, {}, less);
        var raw: std.ArrayList(u8) = .empty;
        for (merged.items) |item| {
            var mode: [8]u8 = undefined;
            try raw.appendSlice(a, try std.fmt.bufPrint(&mode, "{o} ", .{item.mode}));
            try raw.appendSlice(a, item.name);
            try raw.append(a, 0);
            try raw.appendSlice(a, item.id);
        }
        if (raw.items.len > fs.limits.treeBytes) return error.object_too_large;
        if (!ctx.dry) try (try obj.Object.make(a, .tree, raw.items)).store(ctx.r, ctx.project);
        const id = try a.create([20]u8);
        id.* = obj.hash(.tree, raw.items);
        return id;
    }
};

fn root(r: *h.Request, project: S, oid: S) !S {
    return try r.db.one("SELECT tree FROM commits WHERE project=? AND oid=?", .{ project, oid }) orelse error.object_not_found;
}

pub fn update(r: *h.Request, project: S, branch: fs.Branch, onto: S, dry: bool) !S {
    const bases = try graph.bases(r, project, branch.head, onto);
    if (bases.len != 1) {
        try r.detail(.{ .mergeBase = null, .onto = onto, .total = 0, .conflicts = &[_]Conflict{}, .reason = if (bases.len == 0) @as(S, "no_shared_history") else "ambiguous_merge_base" });
        return error.merge_conflict;
    }
    var ctx: Context = .{ .r = r, .project = project, .dry = dry };
    const tree = try ctx.tree(.{ try root(r, project, bases[0]), branch.tree, try root(r, project, onto) }, "", 0) orelse {
        try r.detail(.{ .mergeBase = bases[0], .onto = onto, .total = ctx.count, .conflicts = ctx.conflicts.items });
        return error.merge_conflict;
    };
    if (dry) return branch.head;
    const who = try fmt(r.a, "{s} <{s}@smithers.sh> {d} +0000", .{ r.actor, r.actor, @divFloor(r.now, 1000) });
    const data = try fmt(r.a, "tree {x}\nparent {s}\nparent {s}\nauthor {s}\ncommitter {s}\n\nMerge branch '{s}' into {s}\n", .{ tree, branch.head, onto, who, who, branch.base.?.branch, branch.name });
    const commit = try obj.Object.make(r.a, .commit, data);
    try commit.store(r, project);
    return commit.oid;
}
