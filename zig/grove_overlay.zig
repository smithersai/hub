//! Private edits to files that already exist at a branch head. Nothing here
//! touches Git. All edits on a branch share one base commit: when the head
//! moves they become stale, and a stale edit can only be exported or discarded.
//! The caller owns the transaction and proves that `original` is the text at
//! `head:path`.
const std = @import("std");
const h = @import("common.zig");
const Str = h.Str;
const eq = h.eq;
const fmt = std.fmt.allocPrint;

pub const limits = .{
    .fileBytes = 1 << 20,
    .files = 256,
    .branchBytes = 16 << 20,
    .diffBytes = 4 << 20,
};

const context = 3;
// A file that needs more search than this is shown as one replaced block. The
// diff stays correct but is longer than the shortest one.
const max_depth = 512;
const max_work = 8 << 20;

pub const Change = struct {
    path: Str,
    base: Str,
    original: Str,
    body: Str,
};

pub fn init(db: h.Db) !void {
    try db.exec(
        \\CREATE TABLE IF NOT EXISTS grove_edits(
        \\  branch TEXT NOT NULL,
        \\  path TEXT NOT NULL,
        \\  base TEXT NOT NULL,
        \\  original BLOB NOT NULL,
        \\  body BLOB NOT NULL,
        \\  PRIMARY KEY(branch,path)
        \\) STRICT;
    );
}

fn validHead(oid: Str) bool {
    if (oid.len != 40 and oid.len != 64) return false;
    for (oid) |b| if (!std.ascii.isDigit(b) and !(b >= 'a' and b <= 'f')) return false;
    return true;
}

fn checkPath(path: Str) !void {
    if (path.len == 0 or path.len > 4096 or !std.unicode.utf8ValidateSlice(path)) return error.unsupported_path;
    for (path) |b| if (b < 32 or b == 127) return error.unsupported_path;
    var parts = std.mem.splitScalar(u8, path, '/');
    while (parts.next()) |part| {
        if (part.len == 0 or eq(part, ".") or eq(part, "..") or std.ascii.eqlIgnoreCase(part, ".git")) return error.unsupported_path;
    }
}

fn checkText(text: Str) !void {
    if (text.len > limits.fileBytes) return error.object_too_large;
    if (std.mem.findScalar(u8, text, 0) != null or !std.unicode.utf8ValidateSlice(text)) return error.invalid_request;
}

pub fn dirty(db: h.Db, branch: Str) !bool {
    return db.exists("SELECT 1 FROM grove_edits WHERE branch=? LIMIT 1", .{branch});
}

/// True when the branch has edits made against another head.
pub fn stale(db: h.Db, branch: Str, head: Str) !bool {
    return db.exists("SELECT 1 FROM grove_edits WHERE branch=? AND base<>? LIMIT 1", .{ branch, head });
}

/// Saves the edit. Text equal to the original removes it.
pub fn edit(db: h.Db, branch: Str, head: Str, path: Str, original: Str, body: Str) !void {
    if (branch.len == 0 or branch.len > 255 or !validHead(head)) return error.invalid_request;
    try checkPath(path);
    try checkText(original);
    try checkText(body);
    if (try stale(db, branch, head)) return error.edits_stale;

    // The first edit fixes the original. A later save changes only the body.
    const source = try db.one("SELECT original FROM grove_edits WHERE branch=? AND path=?", .{ branch, path }) orelse original;
    if (eq(source, body)) return discard(db, branch, path);
    {
        const rows = try db.query("SELECT count(*),coalesce(sum(length(original)+length(body)),0) FROM grove_edits WHERE branch=? AND path<>?", .{ branch, path });
        defer rows.deinit();
        if (!try rows.next()) return error.storage_unavailable;
        const used: usize = @intCast(rows.int(1));
        if (rows.int(0) >= limits.files or used + source.len + body.len > limits.branchBytes) return error.push_too_large;
    }
    try db.run(
        \\INSERT INTO grove_edits(branch,path,base,original,body) VALUES(?,?,?,?,?)
        \\ON CONFLICT(branch,path) DO UPDATE SET body=excluded.body
    , .{ branch, path, head, h.Blob{ .data = source }, h.Blob{ .data = body } });
}

/// Works on stale edits too. Removing an edit that is not there succeeds.
pub fn discard(db: h.Db, branch: Str, path: Str) !void {
    try db.run("DELETE FROM grove_edits WHERE branch=? AND path=?", .{ branch, path });
}

/// The edited text, or null when this path has no edit.
pub fn read(db: h.Db, branch: Str, head: Str, path: Str) !?Str {
    const rows = try db.query("SELECT base,body FROM grove_edits WHERE branch=? AND path=?", .{ branch, path });
    defer rows.deinit();
    if (!try rows.next()) return null;
    if (!eq(rows.text(0), head)) return error.edits_stale;
    return try rows.copy(1);
}

/// Every edit in path order, stale or not. `base` and `original` give the
/// receiver what it needs for a three-way merge.
pub fn exportChanges(db: h.Db, branch: Str) ![]const Change {
    const rows = try db.query("SELECT path,base,original,body FROM grove_edits WHERE branch=? ORDER BY path", .{branch});
    defer rows.deinit();
    var changes: std.ArrayList(Change) = .empty;
    while (try rows.next()) try changes.append(db.a, .{
        .path = try rows.copy(0),
        .base = try rows.copy(1),
        .original = try rows.copy(2),
        .body = try rows.copy(3),
    });
    return changes.items;
}

/// A patch that `git apply` accepts at `head`. It is never cut short: a patch
/// above the limit fails with object_too_large.
pub fn diff(db: h.Db, branch: Str, head: Str) !Str {
    if (try stale(db, branch, head)) return error.edits_stale;
    var out: std.ArrayList(u8) = .empty;
    var work: usize = max_work;
    for (try exportChanges(db, branch)) |change| {
        var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer scratch.deinit();
        try patch(db.a, scratch.allocator(), &out, change, &work);
    }
    return out.items;
}

fn put(a: h.Allocator, out: *std.ArrayList(u8), text: Str) !void {
    if (out.items.len + text.len > limits.diffBytes) return error.object_too_large;
    try out.appendSlice(a, text);
}

fn quoted(a: h.Allocator, prefix: Str, path: Str) !Str {
    if (std.mem.findAny(u8, path, "\"\\") == null) return fmt(a, "{s}{s}", .{ prefix, path });
    var out: std.ArrayList(u8) = .empty;
    try out.append(a, '"');
    try out.appendSlice(a, prefix);
    for (path) |b| {
        if (b == '"' or b == '\\') try out.append(a, '\\');
        try out.append(a, b);
    }
    try out.append(a, '"');
    return out.items;
}

fn patch(a: h.Allocator, scratch: h.Allocator, out: *std.ArrayList(u8), change: Change, work: *usize) !void {
    const old = try quoted(scratch, "a/", change.path);
    const new = try quoted(scratch, "b/", change.path);
    // Git ends a name that has a space with a tab, so the name has a clear end.
    const tab: Str = if (std.mem.findScalar(u8, change.path, ' ') != null) "\t" else "";
    try put(a, out, try fmt(scratch, "diff --git {s} {s}\n--- {s}{s}\n+++ {s}{s}\n", .{ old, new, old, tab, new, tab }));

    const ops = try script(scratch, try lines(scratch, change.original), try lines(scratch, change.body), work);
    var at: usize = 0;
    var old_line: usize = 0;
    var new_line: usize = 0;
    while (true) {
        var first = at;
        while (first < ops.len and ops[first].mark == ' ') first += 1;
        if (first == ops.len) return;
        var last = first;
        var next = first;
        while (next < ops.len and next - last <= 2 * context + 1) : (next += 1) {
            if (ops[next].mark != ' ') last = next;
        }
        const start = @max(at, first -| context);
        const end = @min(ops.len, last + 1 + context);
        old_line += start - at;
        new_line += start - at;
        var old_count: usize = 0;
        var new_count: usize = 0;
        for (ops[start..end]) |op| {
            if (op.mark != '+') old_count += 1;
            if (op.mark != '-') new_count += 1;
        }
        try put(a, out, try fmt(scratch, "@@ -{d},{d} +{d},{d} @@\n", .{
            old_line + @intFromBool(old_count > 0), old_count,
            new_line + @intFromBool(new_count > 0), new_count,
        }));
        for (ops[start..end]) |op| {
            try put(a, out, &.{op.mark});
            try put(a, out, op.line);
            if (op.line[op.line.len - 1] != '\n') try put(a, out, "\n\\ No newline at end of file\n");
        }
        old_line += old_count;
        new_line += new_count;
        at = end;
    }
}

/// Lines keep their newline, so a missing final newline counts as a change.
fn lines(a: h.Allocator, text: Str) ![]const Str {
    var out: std.ArrayList(Str) = .empty;
    var start: usize = 0;
    while (start < text.len) {
        const end = if (std.mem.findScalarPos(u8, text, start, '\n')) |i| i + 1 else text.len;
        try out.append(a, text[start..end]);
        start = end;
    }
    return out.items;
}

const Op = struct { mark: u8, line: Str };

fn script(a: h.Allocator, old: []const Str, new: []const Str, work: *usize) ![]const Op {
    const gone = try a.alloc(bool, old.len);
    const added = try a.alloc(bool, new.len);
    @memset(gone, false);
    @memset(added, false);
    var head: usize = 0;
    while (head < old.len and head < new.len and eq(old[head], new[head])) head += 1;
    var tail: usize = 0;
    while (tail < old.len - head and tail < new.len - head and eq(old[old.len - 1 - tail], new[new.len - 1 - tail])) tail += 1;
    const x = old[head .. old.len - tail];
    const y = new[head .. new.len - tail];
    const removed = gone[head..][0..x.len];
    const inserted = added[head..][0..y.len];
    if (x.len == 0 or y.len == 0 or !try shortest(a, x, y, removed, inserted, work)) {
        @memset(removed, true);
        @memset(inserted, true);
    }

    var ops: std.ArrayList(Op) = .empty;
    var i: usize = 0;
    var j: usize = 0;
    while (i < old.len or j < new.len) {
        if (i < old.len and gone[i]) {
            try ops.append(a, .{ .mark = '-', .line = old[i] });
            i += 1;
        } else if (j < new.len and added[j]) {
            try ops.append(a, .{ .mark = '+', .line = new[j] });
            j += 1;
        } else {
            try ops.append(a, .{ .mark = ' ', .line = old[i] });
            i += 1;
            j += 1;
        }
    }
    return ops.items;
}

/// Myers' greedy search. `reach[k]` is the furthest old line on diagonal k.
/// Returns false, with no marks set, when the search passes its limits.
fn shortest(a: h.Allocator, x: []const Str, y: []const Str, gone: []bool, added: []bool, work: *usize) !bool {
    const n: isize = @intCast(x.len);
    const m: isize = @intCast(y.len);
    const max: usize = @min(x.len + y.len, max_depth);
    const origin: isize = @intCast(max + 1);
    const reach = try a.alloc(isize, 2 * max + 3);
    @memset(reach, 0);
    var trace: std.ArrayList([]const isize) = .empty;

    var d: usize = 0;
    const found: usize = search: while (d <= max) : (d += 1) {
        try trace.append(a, try a.dupe(isize, reach[max + 1 - d ..][0 .. 2 * d + 1]));
        const depth: isize = @intCast(d);
        var k: isize = -depth;
        while (k <= depth) : (k += 2) {
            if (work.* == 0) return false;
            work.* -= 1;
            const at: usize = @intCast(origin + k);
            const down = k == -depth or (k != depth and reach[at - 1] < reach[at + 1]);
            var i: isize = if (down) reach[at + 1] else reach[at - 1] + 1;
            var j: isize = i - k;
            while (i < n and j < m and eq(x[@intCast(i)], y[@intCast(j)])) {
                i += 1;
                j += 1;
                work.* -|= 1;
            }
            reach[at] = i;
            if (i >= n and j >= m) break :search d;
        }
    } else return false;

    var i = n;
    var j = m;
    d = found;
    while (d > 0) : (d -= 1) {
        const before = trace.items[d];
        const depth: isize = @intCast(d);
        const k = i - j;
        const at: usize = @intCast(k + depth);
        if (k == -depth or (k != depth and before[at - 1] < before[at + 1])) {
            i = before[at + 1];
            j = i - (k + 1);
            added[@intCast(j)] = true;
        } else {
            i = before[at - 1];
            j = i - (k - 1);
            gone[@intCast(i)] = true;
        }
    }
    return true;
}

const t = std.testing;
const oid_a: [40]u8 = @splat('a');
const oid_b: [40]u8 = @splat('b');
const head_a: Str = &oid_a;
const head_b: Str = &oid_b;

test "unit: edits stay private to a branch and survive a moved head" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    try init(db);

    try edit(db, "main", head_a, "src/a.txt", "one\n", "two\n");
    try edit(db, "main", head_a, "src/a.txt", "one\n", "three\n");
    try edit(db, "main", head_a, "empty", "text\n", "");
    try t.expectEqualStrings("three\n", (try read(db, "main", head_a, "src/a.txt")).?);
    try t.expectEqualStrings("", (try read(db, "main", head_a, "empty")).?);
    try t.expect(try read(db, "other", head_a, "src/a.txt") == null);
    try t.expect(try read(db, "main", head_a, "src/b.txt") == null);

    // A new head blocks reads, diffs and new edits, and loses nothing.
    try t.expect(try stale(db, "main", head_b));
    try t.expectError(error.edits_stale, read(db, "main", head_b, "src/a.txt"));
    try t.expectError(error.edits_stale, diff(db, "main", head_b));
    try t.expectError(error.edits_stale, edit(db, "main", head_b, "src/a.txt", "new\n", "lost\n"));
    try t.expectError(error.edits_stale, edit(db, "main", head_b, "src/b.txt", "b\n", "c\n"));
    const changes = try exportChanges(db, "main");
    try t.expectEqual(@as(usize, 2), changes.len);
    try t.expectEqualStrings("src/a.txt", changes[1].path);
    try t.expectEqualStrings(head_a, changes[1].base);
    try t.expectEqualStrings("one\n", changes[1].original);
    try t.expectEqualStrings("three\n", changes[1].body);

    try discard(db, "main", "empty");
    try edit(db, "main", head_a, "src/a.txt", "one\n", "one\n");
    try t.expect(!try dirty(db, "main"));
    try edit(db, "main", head_b, "src/a.txt", "new\n", "newer\n");
}

test "unit: unsafe paths, binary text and large files are refused" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    for ([_]Str{ "", "/etc/passwd", "a/../b", "./a", "a//b", ".git/config", "a/.GIT/b", "a\nb" }) |path|
        try t.expectError(error.unsupported_path, edit(db, "main", head_a, path, "a", "b"));
    try t.expectError(error.invalid_request, edit(db, "main", "HEAD", "a", "a", "b"));
    try t.expectError(error.invalid_request, edit(db, "main", head_a, "a", "a", "b\x00"));
    try t.expectError(error.invalid_request, edit(db, "main", head_a, "a", "\xff", "b"));
    const large = try arena.allocator().alloc(u8, limits.fileBytes + 1);
    @memset(large, 'x');
    try t.expectError(error.object_too_large, edit(db, "main", head_a, "a", "a", large));
}

test "unit: diff is a patch with context, hunks and final newline marks" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try init(db);
    try t.expectEqualStrings("", try diff(db, "main", head_a));
    try edit(db, "main", head_a, "a b", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n", "1\n2\n3\n4\nfive\n6\n7\n8\n9\n10\n11\n12\n13\n14");
    try edit(db, "main", head_a, "c", "", "new\n");
    try edit(db, "main", head_a, "d\"", "old", "");
    try t.expectEqualStrings(
        "diff --git a/a b b/a b\n--- a/a b\t\n+++ b/a b\t\n" ++
            "@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n" ++
            "@@ -11,4 +11,4 @@\n 11\n 12\n 13\n-14\n+14\n\\ No newline at end of file\n" ++
            "diff --git a/c b/c\n--- a/c\n+++ b/c\n@@ -0,0 +1,1 @@\n+new\n" ++
            "diff --git \"a/d\\\"\" \"b/d\\\"\"\n--- \"a/d\\\"\"\n+++ \"b/d\\\"\"\n" ++
            "@@ -1,1 +0,0 @@\n-old\n\\ No newline at end of file\n",
        try diff(db, "main", head_a),
    );
}

test "unit: every small script rebuilds both sides, with and without search" {
    for (0..16) |left| for (0..32) |right| for ([_]usize{ 0, 3, max_work }) |budget| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        var old: [4]Str = undefined;
        var new: [5]Str = undefined;
        for (&old, 0..) |*line, i| line.* = if ((left >> @intCast(i)) & 1 == 1) "x\n" else "y\n";
        for (&new, 0..) |*line, i| line.* = if ((right >> @intCast(i)) & 1 == 1) "x\n" else "y\n";
        var work = budget;
        var i: usize = 0;
        var j: usize = 0;
        for (try script(a, &old, &new, &work)) |op| {
            if (op.mark != '+') {
                try t.expectEqualStrings(old[i], op.line);
                i += 1;
            }
            if (op.mark != '-') {
                try t.expectEqualStrings(new[j], op.line);
                j += 1;
            }
        }
        try t.expectEqual(old.len, i);
        try t.expectEqual(new.len, j);
    };
}

test "unit: overlay file and byte ceilings admit replacements and reject overflow atomically" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try init(db);

    for (0..limits.files) |i| {
        const path = try fmt(a, "file-{d}", .{i});
        try edit(db, "many", head_a, path, "a", "b");
    }
    try t.expectError(error.push_too_large, edit(db, "many", head_a, "extra", "a", "c"));
    try edit(db, "many", head_a, "file-0", "a", "replacement");
    try t.expectEqual(limits.files, (try exportChanges(db, "many")).len);
    try t.expectEqualStrings("replacement", (try read(db, "many", head_a, "file-0")).?);
    try t.expect(try read(db, "many", head_a, "extra") == null);

    const full = try a.alloc(u8, limits.fileBytes);
    @memset(full, 'x');
    const count = limits.branchBytes / limits.fileBytes;
    for (0..count) |i| {
        try edit(db, "big", head_a, try fmt(a, "file-{d}", .{i}), "", full);
    }
    try t.expectError(error.push_too_large, edit(db, "big", head_a, "extra", "", "y"));
    try edit(db, "big", head_a, "file-0", "", full[1..]);
    try edit(db, "big", head_a, "extra", "", "y");
    try t.expectError(error.push_too_large, edit(db, "big", head_a, "extra", "", "yz"));
    try t.expectEqualStrings("y", (try read(db, "big", head_a, "extra")).?);
    try t.expectEqualStrings("replacement", (try read(db, "many", head_a, "file-0")).?);
}

// Independent quadratic oracle for the bounded line sequences below.
// Insertions and deletions each cost one. There is no substitution operation.
fn distance(old: []const Str, new: []const Str) usize {
    var row: [33]usize = undefined;
    for (0..new.len + 1) |j| row[j] = j;
    for (old, 1..) |x, i| {
        var diagonal = row[0];
        row[0] = i;
        for (new, 1..) |y, j| {
            const above = row[j];
            row[j] = if (std.mem.eql(u8, x, y)) diagonal else 1 + @min(above, row[j - 1]);
            diagonal = above;
        }
    }
    return row[new.len];
}

fn fuzzScript(_: void, smith: *t.Smith) !void {
    const alphabet = [_]Str{ "a\n", "b\n", "a\r\n", "\n", "枝\n", "🌿\n" };
    var buffers: [2][32]Str = undefined;
    var sides: [2][]const Str = undefined;
    for (&buffers, &sides) |*buf, *side| {
        const n = smith.value(u8) % (buf.len + 1);
        for (buf[0..n]) |*line| line.* = alphabet[smith.value(u8) % alphabet.len];
        if (n > 0 and smith.value(bool)) buf[n - 1] = "last";
        side.* = buf[0..n];
    }
    const old, const new = sides;
    for ([_]usize{ smith.value(u8), max_work }) |budget| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        var work = budget;
        var i: usize = 0;
        var j: usize = 0;
        var edits: usize = 0;
        for (try script(arena.allocator(), old, new, &work)) |op| {
            try t.expect(op.mark == ' ' or op.mark == '+' or op.mark == '-');
            if (op.mark != ' ') edits += 1;
            if (op.mark != '+') {
                try t.expect(i < old.len);
                try t.expectEqualStrings(old[i], op.line);
                i += 1;
            }
            if (op.mark != '-') {
                try t.expect(j < new.len);
                try t.expectEqualStrings(new[j], op.line);
                j += 1;
            }
        }
        try t.expectEqual(old.len, i);
        try t.expectEqual(new.len, j);
        if (budget == max_work) try t.expectEqual(distance(old, new), edits);
    }
}

test "fuzz diff reconstructs both files and matches minimum edit distance" {
    try t.fuzz({}, fuzzScript, .{ .corpus = &.{
        "",                          "\x00\x01b\x01",                "\x03aaa\x00\x03aba\x00",
        "\x04abab\x01\x05babab\x00", "\x06abcdef\x00\x06fedcba\x01", "\x20aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb\x00\x10bbbbbbbbbbbbbbbb\x00",
    } });
}

test "unit: literal keys and a 64-digit base survive reversion and rejected exports" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try init(db);
    const oid: [64]u8 = @splat('f');
    for ([_]Str{ "Fix_%", "fix_A", "Fix_B" }) |branch| {
        for ([_]Str{ "src/%_.zig", "src/ab.zig" }) |path|
            try edit(db, branch, &oid, path, "α", "β");
    }
    try edit(db, "Fix_%", &oid, "src/%_.zig", "later", "α");
    try t.expectEqual(1, (try exportChanges(db, "Fix_%")).len);
    try t.expectEqualStrings("β", (try read(db, "Fix_%", &oid, "src/ab.zig")).?);
    for ([_]Str{ "fix_A", "Fix_B" }) |branch| {
        const edits = try exportChanges(db, branch);
        try t.expectEqual(2, edits.len);
        try t.expectEqualStrings("src/%_.zig", edits[0].path);
        try t.expectEqualStrings(&oid, edits[0].base);
    }
    const block = try a.alloc(u8, 1 << 20);
    @memset(block, 'a');
    const replacement = try a.alloc(u8, block.len);
    @memset(replacement, 'b');
    try edit(db, "wide", &oid, "a", block, replacement);
    try t.expect((try diff(db, "wide", &oid)).len > 2 << 20);
    try edit(db, "wide", &oid, "b", block, replacement);
    try t.expectError(error.object_too_large, diff(db, "wide", &oid));
    try t.expectError(error.edits_stale, diff(db, "wide", head_b));
    const intact = try exportChanges(db, "wide");
    try t.expectEqual(2, intact.len);
    for (intact) |change| {
        try t.expectEqualStrings(block, change.original);
        try t.expectEqualStrings(replacement, change.body);
    }
}

test "work budget: diff search ignores unchanged flanks and caps disjoint replacements" {
    for ([_]usize{ 1, 128, 32768 }) |n| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        const old = try a.alloc(Str, n * 2 + 1);
        @memset(old, "a\n");
        const new = try a.dupe(Str, old);
        new[n] = "b\n";
        var work: usize = max_work;
        const localized = try script(a, old, new, &work);
        try t.expectEqual(old.len + 1, localized.len);
        for (localized, 0..) |op, i| {
            const expected: u8 = if (i == n) '-' else if (i == n + 1) '+' else ' ';
            try t.expectEqual(expected, op.mark);
            try t.expectEqualStrings(if (expected == '+') "b\n" else "a\n", op.line);
        }
        // Five diagonals for a single substitution, independent of context.
        try t.expect(max_work - work <= 5);
        @memset(new, "b\n");
        work = max_work;
        const replaced = try script(a, old, new, &work);
        try t.expectEqual(old.len * 2, replaced.len);
        for (replaced, 0..) |op, i| {
            try t.expectEqual(@as(u8, if (i < old.len) '-' else '+'), op.mark);
            try t.expectEqualStrings(if (i < old.len) "a\n" else "b\n", op.line);
        }
        // Independent ceiling even if someone raises the production depth.
        try t.expect(max_work - work <= 131841);
        try t.expect(max_work - work > 0);
    }
}
