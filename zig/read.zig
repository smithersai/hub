//! Git-backed HubFs read routes. The caller has already checked the live
//! project ACL and holds the same transaction for every lookup in a page.
const std = @import("std");
const h = @import("common.zig");
const obj = @import("objects.zig");
const limits = @import("fs.zig").limits;
const S = h.Str;
const R = h.Request;
const eq = h.eq;
const mem = std.mem;
const fmt = std.fmt.allocPrint;
const binary = "application/octet-stream";

pub fn handle(r: *R, project: S, p: []const S) !h.Response {
    if (r.method == .POST and p.len == 2 and eq(p[0], "blobs") and eq(p[1], "batch")) return batch(r, project);
    if (r.method != .GET) return error.route_not_found;
    if (p.len == 1 and eq(p[0], "compare")) return walk(r, project, null);
    if (p.len != 2) return error.route_not_found;
    if (eq(p[0], "trees")) return walk(r, project, p[1]);
    if (eq(p[0], "commits")) return commit(r, project, p[1]);
    if (eq(p[0], "blobs")) return file(r, project, p[1]);
    return error.route_not_found;
}

fn commit(r: *R, project: S, id: S) !h.Response {
    if (!obj.valid(id)) return error.invalid_request;
    const row = try r.db.query("SELECT shallow FROM commits WHERE project=? AND oid=?", .{ project, id });
    defer row.deinit();
    if (!try row.next()) return error.object_not_found;
    const loaded = try obj.Object.load(r.a, r.db, project, id, limits.commitBytes);
    if (loaded.kind != .commit) return error.corrupt_object;
    var info = try obj.parseCommit(r.a, loaded.data);
    info.oid = id;
    info.shallow = row.int(0) != 0;
    return r.json(200, info);
}

const Range = struct { start: usize, end: usize };

fn digits(s: S) bool {
    for (s) |ch| if (!std.ascii.isDigit(ch)) return false;
    return true;
}

fn number(s: S) usize {
    return std.fmt.parseUnsigned(usize, s, 10) catch std.math.maxInt(usize);
}

/// A malformed or multipart Range is ignored. A valid but empty interval
/// gets 416. Internally the end is exclusive, including on zero-length files.
fn interval(r: *R, size: usize) !?Range {
    const raw = r.header("range") orelse return null;
    if (!mem.startsWith(u8, raw, "bytes=")) return null;
    const dash = mem.findScalarPos(u8, raw, 6, '-') orelse return null;
    const left = raw[6..dash];
    const right = raw[dash + 1 ..];
    if (left.len + right.len == 0 or !digits(left) or !digits(right)) return null;
    const start = if (left.len == 0) size -| number(right) else number(left);
    const end = if (left.len == 0 or right.len == 0) size else @min(size, number(right) +| 1);
    if (start >= end) {
        try r.detail(.{ .size = size });
        return error.range_not_satisfiable;
    }
    return .{ .start = start, .end = end };
}

fn file(r: *R, project: S, id: S) !h.Response {
    const o = try obj.Object.load(r.a, r.db, project, id, limits.fileBytes);
    if (o.kind != .blob) return error.object_not_found;
    var response: h.Response = .{ .mime = binary, .sha = o.sha, .etag = try fmt(r.a, "\"{s}\"", .{id}), .body = o.data };
    if (try interval(r, o.data.len)) |range| {
        response.status = 206;
        response.body = o.data[range.start..range.end];
        response.range = try fmt(r.a, "bytes {d}-{d}/{d}", .{ range.start, range.end - 1, o.data.len });
    }
    return response;
}

const Info = struct { sha: S, size: usize };
fn metadata(r: *R, project: S, id: S) !?Info {
    const row = try r.db.query(
        \\SELECT o.sha,length(o.data) FROM grants g JOIN objects o USING(account,oid)
        \\WHERE g.project=? AND g.oid=? AND o.kind='blob'
    , .{ project, id });
    defer row.deinit();
    if (!try row.next()) return null;
    if (row.text(0).len != 64) return error.corrupt_object;
    return .{ .sha = try row.copy(0), .size = @intCast(row.int(1)) };
}

fn checkLimit(r: *R, actual: usize, limit: usize) !void {
    if (actual <= limit) return;
    try r.detail(.{ .limit = limit, .actual = actual });
    return error.batch_too_large;
}

fn batch(r: *R, project: S) !h.Response {
    const v = try r.parse();
    if (v != .object) return error.invalid_request;
    const list = v.object.get("oids") orelse return error.invalid_request;
    if (list != .array) return error.invalid_request;
    const ids = list.array.items;
    try checkLimit(r, ids.len, limits.batchBlobs);
    var bytes: usize = 0;
    for (ids) |item| {
        if (item != .string or !obj.valid(item.string)) return error.invalid_request;
        const info = (try metadata(r, project, item.string)) orelse return error.object_not_found;
        bytes += info.size;
    }
    try checkLimit(r, bytes, limits.batchBytes);
    const out = try r.a.alloc(u8, 8 + 68 * ids.len + bytes);
    @memcpy(out[0..4], "BCH1");
    mem.writeInt(u32, out[4..8], @intCast(ids.len), .little);
    var rest = out[8..];
    for (ids) |item| {
        var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer scratch.deinit();
        const o = try obj.Object.load(scratch.allocator(), r.db, project, item.string, limits.batchBytes);
        @memcpy(rest[0..64], o.sha);
        mem.writeInt(u32, rest[64..68], @intCast(o.data.len), .little);
        @memcpy(rest[68..][0..o.data.len], o.data);
        rest = rest[68 + o.data.len ..];
    }
    return .{ .mime = binary, .body = out };
}

fn pageSize(r: *R, max: usize) !usize {
    const raw = r.query("limit") orelse return max;
    if (raw.len == 0 or raw.len > 15 or !digits(raw)) return error.invalid_request;
    return @max(1, @min(max, number(raw)));
}

const Side = struct {
    kind: S,
    mode: u32,
    oid: S,
    info: ?Info,
    pub fn jsonStringify(self: Side, w: *std.json.Stringify) !void {
        if (self.info) |info| return w.write(.{ .kind = self.kind, .mode = self.mode, .oid = self.oid, .sha256 = info.sha, .size = info.size });
        return w.write(.{ .kind = self.kind, .mode = self.mode, .oid = self.oid });
    }
};

const Change = struct { path: S, status: S, from: ?Side, to: ?Side };

const Pair = struct {
    left: ?obj.Entry,
    right: ?obj.Entry,

    fn item(self: Pair) obj.Entry {
        return self.left orelse self.right.?;
    }

    fn same(self: Pair) bool {
        const x = self.left orelse return false;
        const y = self.right orelse return false;
        return x.mode == y.mode and eq(x.id, y.id);
    }
};

const Cursor = struct {
    iter: obj.Tree,
    entry: ?obj.Entry,

    fn init(data: S) !Cursor {
        var it: obj.Tree = .{ .rest = data };
        return .{ .entry = try it.next(), .iter = it };
    }

    fn take(self: *Cursor) !?obj.Entry {
        const e = self.entry;
        self.entry = try self.iter.next();
        return e;
    }
};

const Folder = struct {
    left: Cursor,
    right: Cursor,
    prefix: usize,
    after: ?S = null,

    // Merge two Git-ordered streams without materializing a directory.
    // A file named x and a directory named x/ occupy different positions.
    fn next(self: *Folder) !?Pair {
        const x = self.left.entry;
        const y = self.right.entry;
        if (x == null and y == null) return null;
        const keep_left = x != null and (y == null or !y.?.less(x.?));
        const keep_right = y != null and (x == null or !x.?.less(y.?));
        return .{
            .left = if (keep_left) try self.left.take() else null,
            .right = if (keep_right) try self.right.take() else null,
        };
    }
};

const Reader = struct {
    r: *R,
    project: S,
    a: h.Allocator,
    trees: std.StringHashMapUnmanaged(S) = .empty,
    tree_bytes: usize = 0,
    opened: usize = 0,
    folders: std.ArrayList(Folder) = .empty,
    binary_page: std.ArrayList(u8) = .empty,
    changes: std.ArrayList(Change) = .empty,
    page_bytes: usize = 16,
    count: usize = 0,
    more: bool = false,

    fn root(self: *Reader, id: S) !S {
        if (!obj.valid(id)) return error.invalid_request;
        if (try self.r.db.one("SELECT tree FROM commits WHERE project=? AND oid=?", .{ self.project, id })) |tree| return tree;
        // A raw tree or an uploaded commit may be listed before a push.
        const kind = (try self.r.db.one("SELECT kind FROM grants JOIN objects USING(account,oid) WHERE project=? AND oid=?", .{ self.project, id })) orelse return error.object_not_found;
        if (eq(kind, "tree")) return id;
        if (!eq(kind, "commit")) return error.object_not_found;
        const o = try obj.Object.load(self.a, self.r.db, self.project, id, limits.commitBytes);
        return (try obj.parseCommit(self.a, o.data)).tree;
    }

    fn cursor(self: *Reader, id: ?S) !Cursor {
        const key = id orelse return Cursor.init("");
        if (self.trees.get(key)) |bytes| return Cursor.init(bytes);
        const o = try obj.Object.load(self.a, self.r.db, self.project, key, limits.treeBytes);
        if (o.kind != .tree) return error.object_not_found;
        self.tree_bytes += o.data.len;
        try checkLimit(self.r, self.tree_bytes, limits.bytesAtOnce / 4);
        try self.trees.put(self.a, o.oid, o.data);
        return Cursor.init(o.data);
    }

    fn descend(self: *Reader, left: ?S, right: ?S, prefix: usize, after: ?S) !void {
        self.opened += 1;
        try checkLimit(self.r, self.opened, 100_000);
        const dir: Folder = .{ .left = try self.cursor(left), .right = try self.cursor(right), .prefix = prefix, .after = after };
        try self.folders.append(self.a, dir);
    }

    fn side(self: *Reader, entry: ?obj.Entry) !?Side {
        const e = entry orelse return null;
        const id = try obj.hex(self.r.a, e.id);
        const kind: S = switch (e.kind()) {
            1 => "file",
            2 => "directory",
            3 => "symlink",
            else => "submodule",
        };
        return .{ .kind = kind, .mode = e.mode, .oid = id, .info = if (e.kind() == 1 or e.kind() == 3) try metadata(self.r, self.project, id) else null };
    }

    fn emit(self: *Reader, path: S, pair: Pair, listing: bool, most: usize) !void {
        const a = self.r.a;
        const bytes = if (listing) 67 + path.len else 512 + (try std.json.Stringify.valueAlloc(self.a, path, .{})).len;
        if (self.count >= most or (self.count > 0 and self.page_bytes + bytes > limits.pageBytes)) {
            self.more = true;
            return;
        }
        self.count += 1;
        self.page_bytes += bytes;
        if (!listing) {
            try self.changes.append(a, .{
                .path = try a.dupe(u8, path),
                .status = if (pair.left == null) "added" else if (pair.right == null) "deleted" else "modified",
                .from = try self.side(pair.left),
                .to = try self.side(pair.right),
            });
            return;
        }
        const item = pair.item();
        const entry = try self.binary_page.addManyAsSlice(a, bytes);
        entry[0] = item.kind();
        mem.writeInt(u32, entry[1..5], item.mode, .little);
        @memset(entry[5..65], 0);
        @memcpy(entry[13..33], item.id);
        if (item.kind() == 1 or item.kind() == 3) {
            if (try metadata(self.r, self.project, &std.fmt.bytesToHex(item.id.*, .lower))) |info| {
                mem.writeInt(u64, entry[5..13], info.size, .little);
                _ = std.fmt.hexToBytes(entry[33..65], info.sha) catch return error.corrupt_object;
            }
        }
        mem.writeInt(u16, entry[65..67], @intCast(path.len), .little);
        @memcpy(entry[67..], path);
    }
};

fn walk(r: *R, project: S, tree: ?S) !h.Response {
    const listing = tree != null;
    const depth = r.query("depth") orelse "1";
    const deep = !listing or eq(depth, "all");
    if (!deep and !eq(depth, "1")) return error.invalid_request;
    const most = try pageSize(r, if (listing) limits.pageEntries else limits.pageRows);
    const after = r.query("after");
    const from = if (listing) "" else r.query("from") orelse return error.invalid_request;
    const to = tree orelse r.query("to") orelse return error.invalid_request;
    var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer scratch.deinit();
    var reader: Reader = .{ .r = r, .project = project, .a = scratch.allocator() };
    const left = if (listing) null else try reader.root(from);
    const right = try reader.root(to);
    if (listing) _ = try reader.binary_page.addManyAsSlice(r.a, 16);
    if (left == null or !eq(left.?, right)) try reader.descend(left, right, 0, if (listing) after else null);

    // Keep one path buffer. Deep trees consume heap frames, never call stack.
    const buf = try reader.a.alloc(u8, 65536);
    while (reader.folders.items.len != 0 and !reader.more) {
        const current = &reader.folders.items[reader.folders.items.len - 1];
        const pair = (try current.next()) orelse {
            if (current.after != null) return error.invalid_request;
            _ = reader.folders.pop();
            continue;
        };
        if (pair.same()) continue;
        const e = pair.item();
        const folder = e.kind() == 2;
        const on_cursor = current.after != null;
        var rest: ?S = null;
        if (current.after) |cursor| {
            const slash = mem.findScalar(u8, cursor, '/');
            if (!eq(e.name, cursor[0 .. slash orelse cursor.len])) continue;
            if (slash) |index| rest = cursor[index + 1 ..];
            current.after = null;
        }
        const end = current.prefix + e.name.len;
        if (end > 65535) return error.unsupported_path;
        @memcpy(buf[current.prefix..end], e.name);
        buf[end] = '/';
        const path = buf[0..end];
        if (!listing) {
            if (after) |cursor| {
                const key = buf[0 .. end + @as(usize, @intFromBool(folder))];
                if (!mem.lessThan(u8, cursor, key) and !(folder and mem.startsWith(u8, cursor, key))) continue;
            }
        }
        if (!on_cursor and (listing or !folder)) try reader.emit(path, pair, listing, most);
        if (deep and folder and !reader.more) {
            const x = if (pair.left) |i| std.fmt.bytesToHex(i.id.*, .lower) else null;
            const y = if (pair.right) |i| std.fmt.bytesToHex(i.id.*, .lower) else null;
            try reader.descend(if (x) |*id| id else null, if (y) |*id| id else null, end + 1, rest);
        }
    }
    if (listing) {
        const data = reader.binary_page.items;
        @memcpy(data[0..4], "SFS1");
        mem.writeInt(u32, data[4..8], 2, .little);
        mem.writeInt(u32, data[8..12], @intCast(reader.count), .little);
        mem.writeInt(u32, data[12..16], @intFromBool(reader.more), .little);
        return .{ .mime = binary, .body = data };
    }
    return r.json(200, .{ .from = from, .to = to, .changes = reader.changes.items, .next = if (reader.more) reader.changes.items[reader.count - 1].path else null });
}

test "depth first SFS1-v2 cursor, file-directory replacement, BCH1 and verified ranges" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try db.exec(@embedFile("schema.sql"));
    try db.exec("INSERT INTO projects(id,account,name,visibility,default_branch,request_id) VALUES('ada/r','ada','r','private','main','1')");
    const repo = "ada/r";
    var r: R = .{ .db = db, .a = a, .now = 0, .method = .GET, .actor = "ada" };
    const blob = try obj.Object.make(a, .blob, "body");
    const id = obj.hash(.blob, blob.data);
    const inner = try obj.Object.make(a, .tree, try mem.concat(a, u8, &.{ "100644 x\x00", &id }));
    const before = try obj.Object.make(a, .tree, try mem.concat(a, u8, &.{ "100644 a\x00", &id }));
    const after = try obj.Object.make(a, .tree, try mem.concat(a, u8, &.{ "100644 a.txt\x00", &id, "40000 a\x00", &obj.hash(.tree, inner.data) }));
    const tip = try obj.Object.make(a, .commit, try fmt(a, "tree {s}\nauthor Ada <ada@local> 1 +0000\ncommitter Ada <ada@local> 1 +0000\n\ntest\n", .{after.oid}));
    for ([_]obj.Object{ blob, inner, before, after, tip }) |o| try o.store(&r, repo);
    try db.run("INSERT INTO commits VALUES(?,?,?,?)", .{ repo, tip.oid, after.oid, false });
    try r.target("/?depth=all&limit=2");
    const page = (try handle(&r, repo, &.{ "trees", tip.oid })).body;
    try t.expectEqualStrings("SFS1", page[0..4]);
    try t.expectEqual(2, mem.readInt(u32, page[4..8], .little));
    try t.expectEqual(2, mem.readInt(u32, page[8..12], .little));
    try t.expectEqual(1, mem.readInt(u32, page[12..16], .little));
    try t.expectEqualStrings("a.txt", page[83..88]);
    try t.expectEqual(2, page[88]);
    try r.target("/?depth=all&after=a&limit=1");
    const last = (try handle(&r, repo, &.{ "trees", after.oid })).body;
    try t.expectEqualStrings("a/x", last[83..]);
    try t.expectEqual(0, mem.readInt(u32, last[12..16], .little));
    try r.target("/?depth=all&after=missing");
    try t.expectError(error.invalid_request, handle(&r, repo, &.{ "trees", after.oid }));
    try r.target(try fmt(a, "/?from={s}&to={s}&limit=1", .{ before.oid, tip.oid }));
    const diff = (try handle(&r, repo, &.{"compare"})).body;
    try t.expect(mem.find(u8, diff, "\"deleted\"") != null);
    try t.expect(mem.find(u8, diff, "\"next\":\"a\"") != null);
    try r.target(try fmt(a, "/?from={s}&to={s}&after=a", .{ before.oid, tip.oid }));
    const rest = (try handle(&r, repo, &.{"compare"})).body;
    try t.expect(mem.find(u8, rest, "\"path\":\"a/x\"") != null);
    try t.expect(mem.find(u8, rest, "\"next\":null") != null);
    const meta = (try handle(&r, repo, &.{ "commits", tip.oid })).body;
    try t.expect(mem.find(u8, meta, "\"shallow\":false") != null);
    r.headers = &.{.{ .name = "Range", .value = "bytes=1-2" }};
    const partial = try handle(&r, repo, &.{ "blobs", blob.oid });
    try t.expectEqual(206, partial.status);
    try t.expectEqualStrings("od", partial.body);
    try t.expectEqualStrings("bytes 1-2/4", partial.range.?);
    r.headers = &.{.{ .name = "Range", .value = "bytes=-1" }};
    try t.expectEqualStrings("y", (try handle(&r, repo, &.{ "blobs", blob.oid })).body);
    r.headers = &.{.{ .name = "Range", .value = "bytes=5-" }};
    try t.expectError(error.range_not_satisfiable, handle(&r, repo, &.{ "blobs", blob.oid }));
    r.method = .POST;
    r.body = try fmt(a, "{{\"oids\":[\"{s}\",\"{s}\"]}}", .{ blob.oid, blob.oid });
    const b = (try handle(&r, repo, &.{ "blobs", "batch" })).body;
    try t.expectEqualStrings("BCH1", b[0..4]);
    try t.expectEqualStrings(blob.sha, b[8..72]);
    try t.expectEqualStrings("body", b[76..80]);
    try t.expectEqualStrings(b[8..80], b[80..]);
    try t.expectError(error.object_not_found, handle(&r, "ada/other", &.{ "blobs", "batch" }));
    try db.run("UPDATE objects SET data=x'00010203' WHERE oid=?", .{blob.oid});
    try t.expectError(error.corrupt_object, handle(&r, repo, &.{ "blobs", "batch" }));
}
