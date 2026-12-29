//! Git object identity, admissible names and structural decoding.
const std = @import("std");
const h = @import("common.zig");
const limits = @import("fs.zig").limits;
const Str = h.Str;
const eq = h.eq;
const Allocator = h.Allocator;
pub const Kind = enum(u4) { commit = 1, tree = 2, blob = 3, tag = 4 };

pub fn hex(a: Allocator, data: Str) !Str {
    return std.fmt.allocPrint(a, "{x}", .{data});
}

pub fn sha256(a: Allocator, data: Str) !Str {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(data, &digest, .{});
    return hex(a, &digest);
}

pub fn valid(oid: Str) bool {
    if (oid.len != 40) return false;
    for (oid) |c| if (!std.ascii.isDigit(c) and !(c >= 'a' and c <= 'f')) return false;
    return true;
}

pub fn hash(kind: Kind, data: Str) [20]u8 {
    var prefix: [48]u8 = undefined;
    const hdr = std.fmt.bufPrint(&prefix, "{s} {d}\x00", .{ @tagName(kind), data.len }) catch unreachable;
    var digest = std.crypto.hash.Sha1.init(.{});
    digest.update(hdr);
    digest.update(data);
    return digest.finalResult();
}

pub const Object = struct {
    oid: Str,
    kind: Kind,
    data: Str,
    sha: Str,

    pub fn make(a: Allocator, kind: Kind, data: Str) !Object {
        return .{ .kind = kind, .data = data, .oid = try hex(a, &hash(kind, data)), .sha = try sha256(a, data) };
    }

    pub fn store(o: Object, r: *h.Request, project: Str) !void {
        const account = project[0..std.mem.findScalar(u8, project, '/').?];
        if (try r.db.one("SELECT sha FROM objects WHERE account=? AND oid=?", .{ account, o.oid })) |known| {
            if (!eq(known, o.sha)) return error.object_collision;
            // Re-uploading known bytes can repair damage but a distinct object
            // can never replace the recorded SHA-256 for a Git identity.
            const saved = try r.db.query("SELECT kind,data FROM objects WHERE account=? AND oid=?", .{ account, o.oid });
            defer saved.deinit();
            if (!try saved.next()) return error.corrupt_object;
            if (!eq(saved.text(0), @tagName(o.kind))) return error.object_collision;
            if (!eq(saved.text(1), o.data)) try r.db.run("UPDATE objects SET data=? WHERE account=? AND oid=?", .{ h.Blob{ .data = o.data }, account, o.oid });
        } else {
            try r.db.run("INSERT INTO objects VALUES(?,?,?,?,?)", .{ account, o.oid, @tagName(o.kind), o.sha, h.Blob{ .data = o.data } });
        }
        try r.db.run("INSERT INTO grants VALUES(?,?,?,?) ON CONFLICT(project,oid) DO UPDATE SET at=excluded.at", .{ project, account, o.oid, r.now });
    }

    pub fn load(a: Allocator, db: h.Db, project: Str, oid: Str, max: usize) !Object {
        if (!valid(oid)) return error.invalid_request;
        const row = try db.query("SELECT o.kind,o.sha,length(o.data),o.data FROM grants g JOIN objects o USING(account,oid) WHERE g.project=? AND g.oid=?", .{ project, oid });
        defer row.deinit();
        if (!try row.next()) return error.object_not_found;
        if (row.int(2) > max) return error.object_too_large;
        const kind = std.meta.stringToEnum(Kind, row.text(0)) orelse return error.corrupt_object;
        const data = try a.dupe(u8, row.text(3));
        const o = try Object.make(a, kind, data);
        if (!eq(o.oid, oid) or !eq(o.sha, row.text(1))) return error.corrupt_object;
        return o;
    }

    pub fn validate(o: Object, a: Allocator, r: *h.Request) !void {
        switch (o.kind) {
            .tree => {
                var it: Tree = .{ .rest = o.data, .request = r };
                var names = std.StringHashMap(void).init(a);
                var prev: ?Entry = null;
                while (try it.next()) |entry| {
                    if (names.count() == limits.pushObjects) return error.push_too_large;
                    if ((try names.getOrPut(entry.name)).found_existing) return error.invalid_object;
                    if (prev) |prior| if (!prior.less(entry)) return error.invalid_object;
                    prev = entry;
                }
            },
            .commit => _ = try parseCommit(a, o.data),
            .tag => if (o.data.len < 48 or !std.mem.startsWith(u8, o.data, "object ") or !valid(o.data[7..47]) or o.data[47] != '\n') return error.invalid_object,
            .blob => {},
        }
    }
};

fn safe(name: Str, symlink: bool) bool {
    if (name.len == 0 or name.len > 4096 or eq(name, ".") or eq(name, "..") or std.mem.findAny(u8, name, "/\\") != null) return false;
    const view = std.unicode.Utf8View.init(name) catch return false;
    var it = view.iterator();
    var buf: [4096]u8 = undefined;
    var n: usize = 0;
    while (it.nextCodepoint()) |cp| switch (cp) {
        0x200c...0x200f, 0x202a...0x202e, 0x206a...0x206f, 0xfeff => {},
        ':' => break,
        else => {
            buf[n] = if (cp > 127) '_' else std.ascii.toLower(@intCast(cp));
            n += 1;
        },
    };
    const normalized = std.mem.trimEnd(u8, buf[0..n], ". ");
    if (eq(normalized, ".git") or eq(normalized, "git~1")) return false;
    if (!symlink) return true;
    if (eq(normalized, ".gitmodules")) return false;
    if (normalized.len != 8) return true;
    if (std.mem.startsWith(u8, normalized, "gitmod~") and normalized[7] >= '1' and normalized[7] <= '4') return false;
    const tilde = std.mem.findScalar(u8, normalized, '~') orelse return true;
    if (tilde > 6 or !std.mem.startsWith(u8, "gi7eba", normalized[0..tilde]) or normalized[tilde + 1] == '0') return true;
    for (normalized[tilde + 1 ..]) |c| if (!std.ascii.isDigit(c)) return true;
    return false;
}

pub const Entry = struct {
    mode: u32,
    name: Str,
    id: *const [20]u8,

    pub fn kind(e: Entry) u8 {
        return switch (e.mode) {
            0o040000 => 2,
            0o120000 => 3,
            0o160000 => 4,
            else => 1,
        };
    }

    pub fn less(lhs: Entry, rhs: Entry) bool {
        const n = @min(lhs.name.len, rhs.name.len);
        const order = std.mem.order(u8, lhs.name[0..n], rhs.name[0..n]);
        if (order != .eq) return order == .lt;
        const x: u8 = if (lhs.name.len > n) lhs.name[n] else if (lhs.kind() == 2) '/' else 0;
        const y: u8 = if (rhs.name.len > n) rhs.name[n] else if (rhs.kind() == 2) '/' else 0;
        return x < y;
    }
};

pub const Tree = struct {
    rest: Str,
    request: ?*h.Request = null,
    pub fn next(it: *Tree) !?Entry {
        const data = it.rest;
        if (data.len == 0) return null;
        const sp = std.mem.findScalar(u8, data, ' ') orelse return error.invalid_object;
        if (sp == 0 or sp > 6) return error.invalid_object;
        for (data[0..sp]) |c| if (c < '0' or c > '7') return error.invalid_object;
        const mode = std.fmt.parseUnsigned(u32, data[0..sp], 8) catch return error.invalid_object;
        switch (mode) {
            0o040000, 0o100644, 0o100755, 0o120000, 0o160000 => {},
            else => return error.invalid_object,
        }
        const end = std.mem.findScalarPos(u8, data, sp + 1, 0) orelse return error.invalid_object;
        if (end + 21 > data.len) return error.invalid_object;
        const name = data[sp + 1 .. end];
        if (!safe(name, mode == 0o120000)) {
            if (it.request) |r| {
                const path = if (name.len > 4096 or !std.unicode.utf8ValidateSlice(name)) @as(Str, "...") else name;
                try r.detail(.{ .path = path, .limit = 4096 });
            }
            return error.unsupported_path;
        }
        it.rest = data[end + 21 ..];
        return .{ .name = name, .mode = mode, .id = data[end + 1 ..][0..20] };
    }
};

const Person = struct { name: Str = "", email: Str = "", at: i64 = 0, timezone: Str = "+0000" };
pub const Commit = struct {
    oid: Str = "",
    tree: Str = "",
    parents: []const Str = &.{},
    shallow: bool = false,
    author: Person = .{},
    committer: Person = .{},
    message: Str = "",
};

fn person(data: Str) Person {
    const start = std.mem.findScalar(u8, data, '<') orelse return .{ .name = data };
    const end = std.mem.findScalarPos(u8, data, start + 1, '>') orelse return .{ .name = data };
    var it = std.mem.tokenizeScalar(u8, data[end + 1 ..], ' ');
    const seconds = std.fmt.parseInt(i64, it.next() orelse "0", 10) catch 0;
    return .{ .name = std.mem.trimEnd(u8, data[0..start], " "), .email = data[start + 1 .. end], .at = seconds *| 1000, .timezone = it.next() orelse "+0000" };
}

/// Only JSON metadata is decoded. The database and object hash always
/// keep the original bytes, including signatures and encoding headers.
fn metadata(a: Allocator, bytes: Str) !Str {
    const header = bytes[0 .. std.mem.find(u8, bytes, "\n\n") orelse bytes.len];
    var latin = false;
    var lines = std.mem.splitScalar(u8, header, '\n');
    while (lines.next()) |line| {
        if (std.ascii.eqlIgnoreCase(line, "encoding ISO-8859-1") or std.ascii.eqlIgnoreCase(line, "encoding latin1")) latin = true;
    }
    if (!latin and std.unicode.utf8ValidateSlice(bytes)) return bytes;
    var out: std.ArrayList(u8) = .empty;
    var i: usize = 0;
    while (i < bytes.len) {
        const c = bytes[i];
        if (c < 128) {
            try out.append(a, c);
        } else if (latin) {
            var pair: [4]u8 = undefined;
            const n = try std.unicode.utf8Encode(c, &pair);
            try out.appendSlice(a, pair[0..n]);
        } else {
            const n = std.unicode.utf8ByteSequenceLength(c) catch 1;
            if (i + n <= bytes.len and std.unicode.utf8ValidateSlice(bytes[i..][0..n])) {
                try out.appendSlice(a, bytes[i..][0..n]);
                i += n;
                continue;
            }
            try out.appendSlice(a, "\u{fffd}");
        }
        i += 1;
    }
    return out.items;
}

pub fn parseCommit(a: Allocator, bytes: Str) !Commit {
    const data = try metadata(a, bytes);
    const end = std.mem.find(u8, data, "\n\n") orelse data.len;
    var it = std.mem.splitScalar(u8, data[0..end], '\n');
    var result = Commit{ .message = if (end == data.len) "" else data[end + 2 ..] };
    var parents: std.ArrayList(Str) = .empty;
    const root = it.next() orelse return error.invalid_object;
    if (!std.mem.startsWith(u8, root, "tree ") or !valid(root[5..])) return error.invalid_object;
    result.tree = root[5..];
    var state: enum { parents, author, committer } = .parents;
    while (it.next()) |line| {
        if (std.mem.startsWith(u8, line, "parent ")) {
            if (state != .parents) return error.invalid_object;
            if (!valid(line[7..])) return error.invalid_object;
            try parents.append(a, line[7..]);
        } else if (std.mem.startsWith(u8, line, "tree ")) return error.invalid_object else if (state == .parents and std.mem.startsWith(u8, line, "author ")) {
            result.author = person(line[7..]);
            state = .author;
        } else if (state == .author and std.mem.startsWith(u8, line, "committer ")) {
            result.committer = person(line[10..]);
            state = .committer;
        } else if (state != .committer) return error.invalid_object;
    }
    if (state != .committer) return error.invalid_object;
    result.parents = parents.items;
    return result;
}

test "canonical Git identity and checkout-safe names" {
    const id = std.fmt.bytesToHex(hash(.blob, "hello\n"), .lower);
    try std.testing.expectEqualStrings("ce013625030ba8dba906f756967f9e9ca394464a", &id);
    for ([_]Str{ ".git", ".GiT.", ".gi\u{200c}t", ".git:stream", "git~1", "..", "a\\b" }) |name| try std.testing.expect(!safe(name, false));
    for ([_]Str{ ".gitmodules", "GITMOD~2", "gi7eba~1" }) |name| try std.testing.expect(!safe(name, true));
    try std.testing.expect(safe(".gitmodules", false));
}
