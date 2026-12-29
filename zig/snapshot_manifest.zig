//! SFS1 uses UTF-16 order for paths. Git uses unsigned byte order and a
//! virtual trailing slash for directories. Keep the two sorts separate.
const std = @import("std");
const mem = std.mem;
const Allocator = mem.Allocator;
const S = []const u8;
const Sha1 = std.crypto.hash.Sha1;
const Sha256 = std.crypto.hash.sha2.Sha256;
pub const max_blob = 128 * 1024 * 1024;
const max_entries = 1_000_000;
const zero_bytes: [64]u8 = @splat('0');
pub const zero = &zero_bytes;

pub fn eq(a: S, b: S) bool {
    return mem.eql(u8, a, b);
}

pub fn sha(a: Allocator, data: S) !S {
    var digest: [32]u8 = undefined;
    Sha256.hash(data, &digest, .{});
    return a.dupe(u8, &std.fmt.bytesToHex(digest, .lower));
}

pub fn cleanSha(a: Allocator, hex: S) !S {
    if (hex.len != 64) return error.invalid_request;
    var raw: [32]u8 = undefined;
    _ = std.fmt.hexToBytes(&raw, hex) catch return error.invalid_request;
    return a.dupe(u8, &std.fmt.bytesToHex(raw, .lower));
}

pub fn path(raw: S) !S {
    const p = mem.trim(u8, raw, "/");
    try validateText(p);
    var parts = mem.splitScalar(u8, p, '/');
    while (parts.next()) |part| {
        if (part.len == 0 or eq(part, ".") or eq(part, "..")) return error.invalid_request;
    }
    return p;
}

pub fn validateText(s: S) !void {
    if (s.len > 0xffff or mem.findScalar(u8, s, 0) != null or !std.unicode.utf8ValidateSlice(s)) return error.invalid_request;
}

pub const Entry = struct {
    path: S,
    kind: enum(u8) { file = 1, dir = 2, symlink = 3 },
    mode: u32,
    size: u64 = 0,
    sha256: S = zero,
    target: ?S = null,

    fn same(left: ?Entry, right: ?Entry) bool {
        const l = left orelse return right == null;
        const r = right orelse return false;
        return l.kind == r.kind and l.mode == r.mode and l.size == r.size and eq(l.sha256, r.sha256) and eq(l.target orelse @as(S, ""), r.target orelse @as(S, ""));
    }

    fn less(_: void, l: Entry, r: Entry) bool {
        for (0..@min(l.path.len, r.path.len)) |i| {
            const x = l.path[i];
            const y = r.path[i];
            if (x == y) continue;
            // The first UTF-16 surrogate of a supplementary character
            // precedes U+E000..U+FFFF, unlike its UTF-8 leading byte.
            if (x >= 0xf0 and (y == 0xee or y == 0xef)) return true;
            if (y >= 0xf0 and (x == 0xee or x == 0xef)) return false;
            return x < y;
        }
        return l.path.len < r.path.len;
    }
};

pub const Change = struct {
    repoId: ?S = null,
    path: S,
    op: enum { put, mkdir, symlink, tombstone },
    kind: ?S = null,
    mode: ?u32 = null,
    size: ?u64 = null,
    sha256: ?S = null,
    target: ?S = null,

    fn entry(c: Change) Entry {
        var result: Entry = .{ .path = c.path, .kind = .dir, .mode = 0o040755 };
        const mode = c.mode orelse 0;
        switch (c.op) {
            .put => {
                result.kind = .file;
                result.mode = 0o100000 | (if (mode == 0) @as(u32, 0o644) else mode & 0o7777);
                result.sha256 = c.sha256.?;
                result.size = c.size orelse 0;
            },
            .mkdir => result.mode = 0o040000 | (if (mode == 0) @as(u32, 0o755) else mode & 0o7777),
            .symlink => {
                result.kind = .symlink;
                result.mode = 0o120000 | (if (mode & 0o7777 == 0) @as(u32, 0o777) else mode & 0o7777);
                result.target = c.target.?;
                result.size = c.target.?.len;
            },
            .tombstone => unreachable,
        }
        return result;
    }
};

const Map = std.StringArrayHashMapUnmanaged(Entry);

fn mapOf(a: Allocator, entries: []const Entry) !Map {
    var map: Map = .empty;
    for (entries) |e| try map.put(a, e.path, e);
    return map;
}

fn validateAncestors(map: *Map, e: Entry) !void {
    for (e.path, 0..) |ch, i| {
        if (ch != '/') continue;
        if (map.get(e.path[0..i])) |p| {
            if (p.kind != .dir) return error.invalid_request;
        }
    }
}

fn sorted(a: Allocator, map: *Map) ![]Entry {
    // Walk upward until an existing parent. Every explicit parent gets
    // its own turn, so a non-directory can never mask an ancestor.
    var expanded: usize = 16;
    for (0..map.count()) |i| {
        const e = map.values()[i];
        expanded += 49 + e.path.len + (e.target orelse @as(S, "")).len;
        if (expanded > max_blob) return error.invalid_request;
        var p = e.path;
        while (mem.findScalarLast(u8, p, '/')) |slash| {
            p = p[0..slash];
            if (map.get(p)) |existing| {
                if (existing.kind != .dir) return error.invalid_request;
                break;
            }
            expanded += 49 + p.len;
            if (expanded > max_blob or map.count() >= max_entries) return error.invalid_request;
            try map.put(a, p, .{ .path = p, .kind = .dir, .mode = 0o040755 });
        }
    }
    // The map is consumed. The values no longer have to track its keys.
    const result = map.values();
    mem.sortUnstable(Entry, result, {}, Entry.less);
    return result;
}

pub fn apply(a: Allocator, base: []const Entry, changes: []const Change) ![]Entry {
    var map = try mapOf(a, base);
    for (changes) |c| {
        const prev = map.get(c.path);
        if (c.op == .tombstone or (c.op != .mkdir and prev != null and prev.?.kind == .dir)) {
            var i = map.count();
            while (i > 0) {
                i -= 1;
                const p = map.keys()[i];
                if (p.len > c.path.len and p[c.path.len] == '/' and mem.startsWith(u8, p, c.path)) map.swapRemoveAt(i);
            }
        }
        if (c.op == .tombstone) {
            _ = map.swapRemove(c.path);
        } else {
            try map.put(a, c.path, c.entry());
            if (map.count() > max_entries) return error.invalid_request;
        }
    }
    return sorted(a, &map);
}

pub const Merge = union(enum) {
    entries: []Entry,
    conflicts: []const S,
};

pub fn merge(a: Allocator, base: []const Entry, ours: []const Entry, theirs: []const Entry) !Merge {
    const b = try mapOf(a, base);
    const o = try mapOf(a, ours);
    const t = try mapOf(a, theirs);
    var result: Map = .empty;
    var problems: std.ArrayList(S) = .empty;
    var paths: Map = .empty;
    for ([_][]const Entry{ base, ours, theirs }) |entries| {
        for (entries) |e| try paths.put(a, e.path, e);
    }
    mem.sortUnstable(Entry, paths.values(), {}, Entry.less);
    for (paths.values()) |e| {
        const old = b.get(e.path);
        const left = o.get(e.path);
        const right = t.get(e.path);
        const selected = if (Entry.same(left, right) or Entry.same(old, right)) left else if (Entry.same(old, left)) right else {
            const reason: S = if (old == null) "add-add" else if (left == null or right == null) "modify-delete" else if (left.?.kind != right.?.kind) "type-conflict" else "modify-modify";
            try problems.append(a, try std.fmt.allocPrint(a, "{s}({s})", .{ e.path, reason }));
            continue;
        };
        if (selected) |item| try result.put(a, item.path, item);
    }
    for (result.values()) |e| {
        var prefix = e.path;
        while (mem.findScalarLast(u8, prefix, '/')) |slash| {
            prefix = prefix[0..slash];
            if (result.get(prefix)) |ancestor| {
                if (ancestor.kind != .dir) try problems.append(a, try std.fmt.allocPrint(a, "{s}(file-dir-conflict)", .{prefix}));
                break;
            }
        }
    }
    if (problems.items.len != 0) return .{ .conflicts = problems.items };
    return .{ .entries = try sorted(a, &result) };
}

pub fn encode(a: Allocator, entries: []const Entry) !S {
    if (entries.len > max_entries) return error.invalid_request;
    var len: usize = 16;
    for (entries) |e| {
        if (e.path.len > 0xffff or (e.target orelse @as(S, "")).len > 0xffff) return error.invalid_request;
        len += 49 + e.path.len + (e.target orelse @as(S, "")).len;
        if (len > max_blob) return error.invalid_request;
    }
    const out = try a.alloc(u8, len);
    @memcpy(out[0..4], "SFS1");
    mem.writeInt(u32, out[4..8], 1, .little);
    mem.writeInt(u32, out[8..12], @intCast(entries.len), .little);
    mem.writeInt(u32, out[12..16], 0, .little);
    var p = out[16..];
    for (entries) |e| {
        p[0] = @backingInt(e.kind);
        mem.writeInt(u32, p[1..5], e.mode, .little);
        mem.writeInt(u64, p[5..13], e.size, .little);
        _ = std.fmt.hexToBytes(p[13..45], e.sha256) catch return error.invalid_request;
        p = p[45..];
        for ([_]S{ e.path, e.target orelse @as(S, "") }) |s| {
            mem.writeInt(u16, p[0..2], @intCast(s.len), .little);
            @memcpy(p[2..][0..s.len], s);
            p = p[2 + s.len ..];
        }
    }
    return out;
}

fn readString(buf: *S) !S {
    if (buf.len < 2) return error.invalid_request;
    const n = mem.readInt(u16, buf.*[0..2], .little);
    buf.* = buf.*[2..];
    if (n > buf.len) return error.invalid_request;
    const s = buf.*[0..n];
    buf.* = buf.*[n..];
    return s;
}

pub fn decode(a: Allocator, bytes: S) ![]Entry {
    if (bytes.len < 16 or bytes.len > max_blob or !eq(bytes[0..4], "SFS1") or mem.readInt(u32, bytes[4..8], .little) != 1 or mem.readInt(u32, bytes[12..16], .little) != 0) return error.invalid_request;
    const count = mem.readInt(u32, bytes[8..12], .little);
    if (count > max_entries or count > (bytes.len - 16) / 50) return error.invalid_request;
    var seen: Map = .empty;
    var p = bytes[16..];
    for (0..count) |_| {
        if (p.len < 49 or p[0] < 1 or p[0] > 3) return error.invalid_request;
        const head = p[0..45];
        p = p[45..];
        const name = try readString(&p);
        const target = try readString(&p);
        if (!eq(try path(name), name) or seen.contains(name)) return error.invalid_request;
        try validateText(target);
        const size = mem.readInt(u64, head[5..13], .little);
        if (size > 9007199254740991 or (target.len != 0 and head[0] != 3)) return error.invalid_request;
        try seen.put(a, name, .{
            .path = name,
            .kind = @fromBackingInt(@intCast(head[0])),
            .mode = mem.readInt(u32, head[1..5], .little),
            .size = size,
            .sha256 = try a.dupe(u8, &std.fmt.bytesToHex(head[13..45].*, .lower)),
            .target = if (target.len == 0) null else target,
        });
    }
    if (p.len != 0) return error.invalid_request;
    for (seen.values()) |e| try validateAncestors(&seen, e);
    return seen.values();
}

pub const Oids = std.StringHashMapUnmanaged([20]u8);

pub fn gitHash(kind: S, data: S) [20]u8 {
    var buf: [64]u8 = undefined;
    const header = std.fmt.bufPrint(&buf, "{s} {d}\x00", .{ kind, data.len }) catch unreachable;
    var hash = Sha1.init(.{});
    hash.update(header);
    hash.update(data);
    return hash.finalResult();
}

const Child = struct {
    key: S,
    mode: S,
    oid: [20]u8,

    fn less(_: void, l: Child, r: Child) bool {
        return mem.lessThan(u8, l.key, r.key);
    }
};

fn directory(a: Allocator, children: []Child) ![20]u8 {
    mem.sortUnstable(Child, children, {}, Child.less);
    var data: std.ArrayList(u8) = .empty;
    for (children) |child| {
        try data.appendSlice(a, child.mode);
        try data.append(a, ' ');
        try data.appendSlice(a, mem.trimEnd(u8, child.key, "/"));
        try data.append(a, 0);
        try data.appendSlice(a, &child.oid);
    }
    return gitHash("tree", data.items);
}

/// Entries are canonical. Reverse order places children before their parent
/// and avoids recursion on deeply nested input. Git omits empty directories.
pub fn treeOid(a: Allocator, entries: []const Entry, blobs: Oids) !S {
    var dirs: std.StringHashMapUnmanaged(std.ArrayList(Child)) = .empty;
    var i = entries.len;
    while (i != 0) {
        i -= 1;
        const e = entries[i];
        const slash = mem.findScalarLast(u8, e.path, '/');
        const parent = if (slash) |j| e.path[0..j] else @as(S, "");
        const name = if (slash) |j| e.path[j + 1 ..] else e.path;
        const oid = switch (e.kind) {
            .dir => try directory(a, (dirs.get(e.path) orelse continue).items),
            .symlink => gitHash("blob", e.target orelse @as(S, "")),
            .file => blobs.get(e.sha256) orelse return error.corrupt_object,
        };
        const slot = try dirs.getOrPut(a, parent);
        if (!slot.found_existing) slot.value_ptr.* = .empty;
        try slot.value_ptr.append(a, .{
            .key = if (e.kind == .dir) try mem.concat(a, u8, &.{ name, "/" }) else name,
            .mode = switch (e.kind) {
                .dir => "40000",
                .symlink => "120000",
                .file => if (e.mode & 0o111 != 0) "100755" else "100644",
            },
            .oid = oid,
        });
    }
    const id = if (dirs.get("")) |root| try directory(a, root.items) else gitHash("tree", "");
    return a.dupe(u8, &std.fmt.bytesToHex(id, .lower));
}

pub const Commit = struct {
    commitId: S,
    repoId: S,
    parentIds: []const S,
    manifestSha256: S,
    gitTreeOid: S,
    gitCommitOid: S,
    author: S,
    message: S,
    timestampSec: i64,
};

pub fn commit(a: Allocator, repo: S, manifest: S, tree: S, parent: ?Commit, actor: S, time: i64, message: S) !Commit {
    const fmt = std.fmt.allocPrint;
    const payload = try fmt(a, "sfs-commit-v1\x00{s}\x00{s}\x00{s}\x00{s}\x00{s}@smithers.sh\x00{d}\x00{s}", .{
        repo, manifest, if (parent) |p| p.commitId else @as(S, ""), actor, actor, time, message,
    });
    const identity = try fmt(a, "{s} <{s}@smithers.sh> {d} +0000", .{ actor, actor, time });
    const parent_line = if (parent) |p| try fmt(a, "parent {s}\n", .{p.gitCommitOid}) else @as(S, "");
    const git = try fmt(a, "tree {s}\n{s}author {s}\ncommitter {s}\n\n{s}{s}", .{
        tree, parent_line, identity, identity, message, if (mem.endsWith(u8, message, "\n")) @as(S, "") else "\n",
    });
    return .{
        .commitId = (try sha(a, payload))[0..40],
        .repoId = repo,
        .parentIds = if (parent) |p| try a.dupe(S, &.{p.commitId}) else &.{},
        .manifestSha256 = manifest,
        .gitTreeOid = tree,
        .gitCommitOid = try a.dupe(u8, &std.fmt.bytesToHex(gitHash("commit", git), .lower)),
        .author = actor,
        .message = message,
        .timestampSec = time,
    };
}

test "SFS1, Git and snapshot identities match Manifest.ts and GitFormat.ts" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const hash = try sha(a, "42");
    const entries = try apply(a, &.{}, &.{
        .{ .op = .put, .path = "a/file", .size = 2, .sha256 = hash },
        .{ .op = .symlink, .path = "a.txt", .target = "hello" },
        .{ .op = .mkdir, .path = "empty" },
        .{ .op = .mkdir, .path = "😀" },
        .{ .op = .mkdir, .path = "\u{e000}" },
    });
    const bytes = try encode(a, entries);
    const manifest = try sha(a, bytes);
    try std.testing.expectEqualStrings("bbfa2f5604f89d227171c1eeb81dc0db8992cebb304217319f346fd1f18ebbaf", manifest);
    try std.testing.expectEqualStrings(bytes, try encode(a, try decode(a, bytes)));
    try std.testing.expectError(error.invalid_request, decode(a, bytes[0 .. bytes.len - 1]));
    var blobs: Oids = .empty;
    try blobs.put(a, hash, gitHash("blob", "42"));
    const tree = try treeOid(a, entries, blobs);
    try std.testing.expectEqualStrings("14c1bdf240d14b2deb876567abe9d96f4eb670e5", tree);
    const result = try commit(a, "org/name", manifest, tree, null, "alice", 123, "msg");
    try std.testing.expectEqualStrings("e1c01a7d102df8db9cdeba4377becaf3637365a4", result.gitCommitOid);
    try std.testing.expectEqualStrings("c1388b084ec1f15f1745e19d9178734447aa1a89", result.commitId);
}

test "delta and three-way merge preserve directory boundaries" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const base = try apply(a, &.{}, &.{.{ .op = .mkdir, .path = "a" }});
    const ours = try apply(a, base, &.{.{ .op = .symlink, .path = "a", .target = "other" }});
    const theirs = try apply(a, base, &.{.{ .op = .mkdir, .path = "a/b" }});
    try std.testing.expectEqualStrings("a(file-dir-conflict)", (try merge(a, base, ours, theirs)).conflicts[0]);
    try std.testing.expectError(error.invalid_request, apply(a, ours, &.{.{ .op = .mkdir, .path = "a/b" }}));
    const clean = try apply(a, theirs, &.{.{ .op = .tombstone, .path = "a" }});
    try std.testing.expectEqual(0, clean.len);
}
