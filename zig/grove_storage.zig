//! Projects how much file content the local branches hold. Each branch tip is one
//! full view of its files with its saved edits in place. A selected detached
//! HEAD is one more view. Payloads that are equal count once in `used_bytes` and
//! once per appearance in `baseline_bytes`.
//!
//! These are sizes of content. Nothing here measures a disk. History, Git
//! compression, untracked files, submodule contents and database overhead are
//! outside the scope. A number that cannot be proven is null.
const std = @import("std");
const h = @import("common.zig");
const git = @import("grove_git.zig");
const Str = h.Str;
const eq = h.eq;
const Allocator = h.Allocator;

const Limits = struct {
    /// Distinct commits, each of which costs one Git process.
    heads: usize = 24,
    /// Listing text over all commits.
    tree_bytes: usize = 12 << 20,
    /// Listed paths over all commits.
    paths: usize = 150_000,
    edits: usize = 4096,
    edit_bytes: usize = 32 << 20,
};

pub const Summary = struct {
    /// ready or unavailable.
    status: Str,
    /// limit, stale_edits, missing or incomplete. Null when ready.
    reason: ?Str = null,
    scope: Str = "local_branch_views",
    basis: Str = "logical_content",
    views: ?u64,
    used_bytes: ?u64 = null,
    saved_bytes: ?u64 = null,
    baseline_bytes: ?u64 = null,
    /// Unique payloads that at least two views hold.
    shared_bytes: ?u64 = null,
    /// Unique payloads that exactly one view holds.
    private_bytes: ?u64 = null,
    /// Every saved edit body in these views. These bytes are also in `used_bytes`.
    edit_bytes: ?u64 = null,
    /// Always null because no disk is measured.
    disk_bytes: ?u64 = null,
};

pub fn unavailable(views: ?usize, reason: Str) Summary {
    return .{ .status = "unavailable", .reason = reason, .views = views };
}

/// `repo` is the canonical work-tree root. The caller holds one transaction for
/// the whole call, so the saved edits cannot change between reads. Only running
/// out of memory or cancellation is an error. Other failures give a reason.
pub fn measure(db: h.Db, io: std.Io, repo: Str, view: git.View) !Summary {
    return collect(db, view, Repository{ .io = io, .repo = repo, .start = std.Io.Timestamp.now(io, .awake) }, .{});
}

const Repository = struct {
    io: std.Io,
    repo: Str,
    start: std.Io.Timestamp,

    fn tree(r: Repository, a: Allocator, head: Str, limit: usize) !Str {
        // A cold measurement shares one time budget across all Git processes.
        const elapsed = r.start.durationTo(std.Io.Timestamp.now(r.io, .awake)).toMilliseconds();
        if (elapsed >= 1500) return error.busy;
        return git.listSizes(a, r.io, r.repo, head, limit, @intCast(1500 - elapsed));
    }
};

fn collect(db: h.Db, view: git.View, source: anytype, limits: Limits) !Summary {
    const detached = view.branch.len == 0 and view.head.len != 0;
    const views = view.branches.len + @intFromBool(detached);
    if (view.truncated) return unavailable(null, "limit");
    if (view.heads.len != view.branches.len) return unavailable(views, "incomplete");

    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    var meter: Meter = .{ .a = arena.allocator(), .limits = limits };
    meter.fill(db, view, detached, source) catch |err| return unavailable(views, try reasonFor(err));
    return meter.summary(views);
}

/// A reason is a fixed word, so it cannot carry a path or an object ID.
fn reasonFor(err: anyerror) error{ OutOfMemory, Canceled }!Str {
    return switch (err) {
        error.OutOfMemory => error.OutOfMemory,
        error.Canceled => error.Canceled,
        error.object_too_large, error.Overflow, error.busy => "limit",
        error.edits_stale => "stale_edits",
        error.object_not_found => "missing",
        else => "incomplete",
    };
}

/// A Git blob ID as bytes. A SHA-1 ID leaves the last 12 bytes zero.
const Oid = [32]u8;

const Payload = struct { size: u64, view: usize, shared: bool };

/// One view's text for a path. `next` is another view's edit of the same path.
const Edit = struct { view: usize, oid: Oid, size: u64, next: ?*const Edit };

/// One distinct commit and the views that show it.
const Tip = struct {
    head: Str,
    views: usize = 0,
    view_sum: usize = 0,
    edits: std.StringHashMapUnmanaged(*const Edit) = .empty,
    edit_count: usize = 0,
};

const Place = struct { view: usize, tip: usize };

const Meter = struct {
    a: Allocator,
    limits: Limits,
    tips: std.ArrayList(Tip) = .empty,
    branches: std.StringHashMapUnmanaged(Place) = .empty,
    payloads: std.AutoHashMapUnmanaged(Oid, Payload) = .empty,
    paths: usize = 0,
    baseline: u64 = 0,
    edit_bytes: u64 = 0,

    fn fill(m: *Meter, db: h.Db, view: git.View, detached: bool, source: anytype) !void {
        for (view.branches, view.heads, 0..) |name, head, id| {
            const slot = try m.branches.getOrPut(m.a, name);
            // Two names that read the same cannot be matched to their edits.
            if (slot.found_existing) return error.incomplete;
            slot.value_ptr.* = .{ .view = id, .tip = try m.addView(head, id) };
        }
        if (detached) _ = try m.addView(view.head, view.branches.len);

        // Stale or oversized edits are found before any Git process starts.
        try m.loadEdits(db);

        var left = m.limits.tree_bytes;
        for (m.tips.items) |*tip| {
            var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
            defer scratch.deinit();
            const listing = try source.tree(scratch.allocator(), tip.head, left);
            if (listing.len > left) return error.object_too_large;
            left -= listing.len;
            try m.addTree(tip, listing);
        }
    }

    /// Returns the index of the commit that this view shows.
    fn addView(m: *Meter, head: Str, id: usize) !usize {
        const index = for (m.tips.items, 0..) |tip, i| {
            if (eq(tip.head, head)) break i;
        } else blk: {
            if (parseOid(head) == null) return error.incomplete;
            if (m.tips.items.len >= m.limits.heads) return error.object_too_large;
            try m.tips.append(m.a, .{ .head = head });
            break :blk m.tips.items.len - 1;
        };
        const tip = &m.tips.items[index];
        tip.views += 1;
        tip.view_sum += id;
        return index;
    }

    /// Edits of a branch that is no longer in the view are skipped.
    fn loadEdits(m: *Meter, db: h.Db) !void {
        var edited: std.ArrayList(Str) = .empty;
        {
            // SQLite answers this from row headers without loading a body.
            const rows = try db.query("SELECT branch,base,count(*),sum(length(body)) FROM grove_edits GROUP BY branch,base", .{});
            defer rows.deinit();
            var count: u64 = 0;
            var bytes: u64 = 0;
            while (try rows.next()) {
                const entry = m.branches.getEntry(rows.text(0)) orelse continue;
                if (!eq(rows.text(1), m.tips.items[entry.value_ptr.tip].head)) return error.edits_stale;
                count += @intCast(rows.int(2));
                bytes += @intCast(rows.int(3));
                if (count > m.limits.edits or bytes > m.limits.edit_bytes) return error.object_too_large;
                try edited.append(m.a, entry.key_ptr.*);
            }
        }
        for (edited.items) |name| try m.loadBranch(db, name, m.branches.get(name).?);
    }

    fn loadBranch(m: *Meter, db: h.Db, name: Str, place: Place) !void {
        const tip = &m.tips.items[place.tip];
        const rows = try db.query("SELECT path,base,body FROM grove_edits WHERE branch=?", .{name});
        defer rows.deinit();
        while (try rows.next()) {
            if (!eq(rows.text(1), tip.head)) return error.edits_stale;
            const body = rows.text(2);
            const edit = try m.a.create(Edit);
            edit.* = .{ .view = place.view, .oid = blobOid(body, tip.head.len), .size = body.len, .next = null };
            m.edit_bytes = try std.math.add(u64, m.edit_bytes, body.len);

            const slot = try tip.edits.getOrPut(m.a, try m.a.dupe(u8, rows.text(0)));
            if (slot.found_existing) edit.next = slot.value_ptr.*;
            slot.value_ptr.* = edit;
            tip.edit_count += 1;
        }
    }

    fn addTree(m: *Meter, tip: *const Tip, listing: Str) !void {
        var rest = listing;
        var last: Str = "";
        var applied: usize = 0;
        while (rest.len != 0) {
            m.paths += 1;
            if (m.paths > m.limits.paths) return error.object_too_large;
            const end = std.mem.findScalar(u8, rest, 0) orelse return error.incomplete;
            const file = try parseRecord(rest[0..end], tip.head.len);
            rest = rest[end + 1 ..];
            // Git lists full paths in byte order. Anything else could repeat a path.
            if (std.mem.order(u8, last, file.path) != .lt) return error.incomplete;
            last = file.path;
            if (!file.submodule) applied += try m.addFile(tip, file);
        }
        // An edit without its file means that the listing or the edit is wrong.
        if (applied != tip.edit_count) return error.incomplete;
    }

    /// Adds one path for every view of this commit. Returns the edits applied.
    fn addFile(m: *Meter, tip: *const Tip, file: File) !usize {
        var plain = tip.views;
        // View numbers are distinct. After the edited views are subtracted, a
        // single remaining view is left as its own number.
        var remaining = tip.view_sum;
        var next = tip.edits.get(file.path);
        while (next) |edit| : (next = edit.next) {
            plain -= 1;
            remaining -= edit.view;
            try m.addPayload(edit.oid, edit.size, edit.view, 1);
        }
        if (plain != 0) try m.addPayload(file.oid, file.size, remaining, plain);
        return tip.views - plain;
    }

    /// `view` names the holder only when `copies` is 1.
    fn addPayload(m: *Meter, oid: Oid, size: u64, view: usize, copies: usize) !void {
        m.baseline = try std.math.add(u64, m.baseline, try std.math.mul(u64, size, copies));
        const slot = try m.payloads.getOrPut(m.a, oid);
        if (!slot.found_existing) {
            slot.value_ptr.* = .{ .size = size, .view = view, .shared = copies > 1 };
            return;
        }
        // One ID has one size.
        if (slot.value_ptr.size != size) return error.incomplete;
        if (copies > 1 or slot.value_ptr.view != view) slot.value_ptr.shared = true;
    }

    /// Each payload is also in the baseline, so these sums cannot overflow.
    fn summary(m: *const Meter, views: usize) Summary {
        var shared: u64 = 0;
        var private: u64 = 0;
        var it = m.payloads.valueIterator();
        while (it.next()) |payload| {
            if (payload.shared) shared += payload.size else private += payload.size;
        }
        const used = shared + private;
        return .{
            .status = "ready",
            .views = views,
            .used_bytes = used,
            .saved_bytes = m.baseline - used,
            .baseline_bytes = m.baseline,
            .shared_bytes = shared,
            .private_bytes = private,
            .edit_bytes = m.edit_bytes,
        };
    }
};

const File = struct { path: Str, oid: Oid, size: u64 = 0, submodule: bool = false };

/// Reads `mode kind oid size<TAB>path`. Git pads the size with spaces.
fn parseRecord(record: Str, hex_len: usize) !File {
    const tab = std.mem.findScalar(u8, record, '\t') orelse return error.incomplete;
    const path = record[tab + 1 ..];
    var fields = std.mem.tokenizeScalar(u8, record[0..tab], ' ');
    const mode = fields.next() orelse return error.incomplete;
    const kind = fields.next() orelse return error.incomplete;
    const hex = fields.next() orelse return error.incomplete;
    const size = fields.next() orelse return error.incomplete;
    if (fields.next() != null or path.len == 0 or hex.len != hex_len) return error.incomplete;
    const oid = parseOid(hex) orelse return error.incomplete;

    if (eq(mode, "160000")) {
        if (!eq(kind, "commit") or !eq(size, "-")) return error.incomplete;
        return .{ .path = path, .oid = oid, .submodule = true };
    }
    const regular = mode.len == 6 and std.mem.startsWith(u8, mode, "100");
    if (!eq(kind, "blob") or !(regular or eq(mode, "120000"))) return error.incomplete;
    // Git prints this when the object is not in the local repository.
    if (eq(size, "BAD")) return error.object_not_found;
    // parseInt alone would also accept a sign and underscores.
    for (size) |b| if (!std.ascii.isDigit(b)) return error.incomplete;
    return .{ .path = path, .oid = oid, .size = try std.fmt.parseInt(u64, size, 10) };
}

fn parseOid(hex: Str) ?Oid {
    if (hex.len != 40 and hex.len != 64) return null;
    for (hex) |b| if (!std.ascii.isDigit(b) and !(b >= 'a' and b <= 'f')) return null;
    var oid: Oid = @splat(0);
    _ = std.fmt.hexToBytes(&oid, hex) catch return null;
    return oid;
}

/// The ID that Git would give this text, in the hash format of the repository.
fn blobOid(body: Str, hex_len: usize) Oid {
    return if (hex_len == 40)
        digest(std.crypto.hash.Sha1, body)
    else
        digest(std.crypto.hash.sha2.Sha256, body);
}

fn digest(comptime Hash: type, body: Str) Oid {
    var prefix: [32]u8 = undefined;
    const header = std.fmt.bufPrint(&prefix, "blob {d}\x00", .{body.len}) catch unreachable;
    var hash = Hash.init(.{});
    hash.update(header);
    hash.update(body);
    var oid: Oid = @splat(0);
    hash.final(oid[0..Hash.digest_length]);
    return oid;
}

const t = std.testing;
const fmt = std.fmt.allocPrint;
const oid_a: [40]u8 = @splat('a');
const oid_b: [40]u8 = @splat('b');
const oid_c: [40]u8 = @splat('c');
const long_a: [64]u8 = @splat('a');
const head_a: Str = &oid_a;
const head_b: Str = &oid_b;
const head_c: Str = &oid_c;
const head_long: Str = &long_a;

const Tree = struct { head: Str, listing: Str };

/// Answers from memory and counts the commits that were read.
const Fake = struct {
    trees: []const Tree,
    reads: *usize,

    fn tree(f: Fake, a: Allocator, head: Str, limit: usize) !Str {
        f.reads.* += 1;
        for (f.trees) |item| {
            if (!eq(item.head, head)) continue;
            if (item.listing.len > limit) return error.object_too_large;
            return a.dupe(u8, item.listing);
        }
        return error.git_failed;
    }
};

const Lab = struct {
    a: Allocator,
    db: h.Db,
    reads: usize = 0,

    fn init(a: Allocator) !Lab {
        const db = try h.Db.open(a, ":memory:");
        errdefer db.deinit();
        try @import("grove_overlay.zig").init(db);
        return .{ .a = a, .db = db };
    }

    fn save(lab: *Lab, branch: Str, base: Str, path: Str, body: Str) !void {
        try lab.db.run("INSERT INTO grove_edits(branch,path,base,original,body) VALUES(?,?,?,?,?)", .{ branch, path, base, h.Blob{ .data = "original" }, h.Blob{ .data = body } });
    }

    fn run(lab: *Lab, view: git.View, trees: []const Tree, limits: Limits) !Summary {
        lab.reads = 0;
        return collect(lab.db, view, Fake{ .trees = trees, .reads = &lab.reads }, limits);
    }

    fn file(lab: *Lab, path: Str, body: Str) !Str {
        return lab.record("100644", 40, path, body);
    }

    fn record(lab: *Lab, mode: Str, hex_len: usize, path: Str, body: Str) !Str {
        const oid = blobOid(body, hex_len);
        const bytes: Str = oid[0 .. hex_len / 2];
        return fmt(lab.a, "{s} blob {x} {d: >7}\t{s}\x00", .{ mode, bytes, body.len, path });
    }

    fn join(lab: *Lab, parts: []const Str) !Str {
        return std.mem.concat(lab.a, u8, parts);
    }
};

fn testView(branches: []const Str, heads: []const Str) git.View {
    return .{ .owner = "", .repo = "", .branch = "main", .branches = branches, .heads = heads };
}

const Sizes = struct { baseline: u64, shared: u64, private: u64, edits: u64 = 0 };

fn expectReady(views: u64, want: Sizes, got: Summary) !void {
    try t.expectEqualStrings("ready", got.status);
    try t.expect(got.reason == null);
    try t.expectEqual(@as(?u64, views), got.views);
    try t.expectEqual(@as(?u64, want.baseline), got.baseline_bytes);
    try t.expectEqual(@as(?u64, want.shared), got.shared_bytes);
    try t.expectEqual(@as(?u64, want.private), got.private_bytes);
    try t.expectEqual(@as(?u64, want.edits), got.edit_bytes);
    try t.expectEqual(@as(?u64, want.shared + want.private), got.used_bytes);
    try t.expectEqual(@as(?u64, want.baseline - want.shared - want.private), got.saved_bytes);
    try t.expect(got.disk_bytes == null);
}

fn expectUnavailable(views: ?u64, reason: Str, got: Summary) !void {
    try t.expectEqualStrings("unavailable", got.status);
    try t.expectEqualStrings(reason, got.reason.?);
    try t.expectEqual(views, got.views);
    for ([_]?u64{ got.used_bytes, got.saved_bytes, got.baseline_bytes, got.shared_bytes, got.private_bytes, got.edit_bytes, got.disk_bytes }) |value|
        try t.expect(value == null);
}

test "unit: storage payload IDs match Git in both hash formats" {
    try t.expectEqual(parseOid("ce013625030ba8dba906f756967f9e9ca394464a").?, blobOid("hello\n", 40));
    try t.expectEqual(parseOid("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391").?, blobOid("", 40));
    try t.expectEqual(parseOid("473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813").?, blobOid("", 64));
    for ([_]Str{ "", "HEAD", oid_a[0..39], "A" ++ oid_a[0..39] }) |bad| try t.expect(parseOid(bad) == null);
}

test "unit: storage counts equal payloads once across paths and branches" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();

    const module = try fmt(lab.a, "160000 commit {s}       -\tmodule\x00", .{head_c});
    const first = try lab.join(&.{ try lab.file("a", "same"), try lab.file("b\n\t c", "same"), try lab.file("empty", ""), try lab.file("only", "12"), try lab.record("120000", 40, "z", "target") });
    const second = try lab.join(&.{ try lab.file("a", "same"), module, try lab.record("100755", 40, "run", "target"), try lab.file("twin", "xyz"), try lab.file("twin2", "xyz") });
    const trees = [_]Tree{ .{ .head = head_a, .listing = first }, .{ .head = head_b, .listing = second } };

    // A link and a file with the same bytes are one payload, as in Git. A payload
    // that repeats inside one view stays private to it.
    const got = try lab.run(testView(&.{ "main", "topic" }, &.{ head_a, head_b }), &trees, .{});
    try expectReady(2, .{ .baseline = 16 + 16, .shared = 4 + 6, .private = 2 + 3 }, got);

    // The same tree format works with SHA-256.
    const wide = [_]Tree{.{ .head = head_long, .listing = try lab.record("100644", 64, "a", "same") }};
    try lab.save("main", head_long, "a", "edited");
    try expectReady(2, .{ .baseline = 10, .shared = 0, .private = 10, .edits = 6 }, try lab.run(testView(&.{ "main", "topic" }, &.{ head_long, head_long }), &wide, .{}));
}

test "unit: storage applies saved edits in place and reads each commit once" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    const trees = [_]Tree{.{ .head = head_a, .listing = try lab.join(&.{ try lab.file("a", "four"), try lab.file("b", "seven77") }) }};
    const pair = testView(&.{ "main", "topic" }, &.{ head_a, head_a });

    try expectReady(2, .{ .baseline = 22, .shared = 11, .private = 0 }, try lab.run(pair, &trees, .{}));
    try t.expectEqual(1, lab.reads);

    // One view keeps the committed text, so that payload now has one holder.
    try lab.save("topic", head_a, "a", "edited");
    try expectReady(2, .{ .baseline = 24, .shared = 7, .private = 10, .edits = 6 }, try lab.run(pair, &trees, .{}));

    // Equal edits are one payload in two views, and both bodies are saved.
    try lab.save("main", head_a, "a", "edited");
    try expectReady(2, .{ .baseline = 26, .shared = 13, .private = 0, .edits = 12 }, try lab.run(pair, &trees, .{}));

    // An edit can equal other committed content, and an empty edit adds nothing.
    try lab.db.exec("DELETE FROM grove_edits");
    try lab.save("main", head_a, "a", "seven77");
    try lab.save("topic", head_a, "a", "");
    try expectReady(2, .{ .baseline = 21, .shared = 7, .private = 0, .edits = 7 }, try lab.run(pair, &trees, .{}));

    // A detached HEAD is one more view and takes no edits.
    var detached = pair;
    detached.branch = "";
    detached.head = head_a;
    try expectReady(3, .{ .baseline = 32, .shared = 7, .private = 4, .edits = 7 }, try lab.run(detached, &trees, .{}));
    try t.expectEqual(1, lab.reads);
}

test "unit: storage ignores orphan edits and reports real zeros" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    try lab.save("deleted", head_b, "secret", "body");
    try lab.save("Main", head_b, "secret", "body");

    try expectReady(0, .{ .baseline = 0, .shared = 0, .private = 0 }, try lab.run(testView(&.{}, &.{}), &.{}, .{}));
    try t.expectEqual(0, lab.reads);
    const empty = [_]Tree{.{ .head = head_a, .listing = "" }};
    const got = try lab.run(testView(&.{"main"}, &.{head_a}), &empty, .{ .edits = 0, .edit_bytes = 0 });
    try expectReady(1, .{ .baseline = 0, .shared = 0, .private = 0 }, got);

    const json = try std.json.Stringify.valueAlloc(lab.a, got, .{});
    for ([_]Str{ "\"reason\":null", "\"used_bytes\":0", "\"disk_bytes\":null", "\"scope\":\"local_branch_views\"", "\"basis\":\"logical_content\"" }) |part|
        try t.expect(std.mem.find(u8, json, part) != null);
}

test "unit: storage gives a reason and no numbers when it cannot measure" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    const listing = try lab.join(&.{ try lab.file("a", "one"), try lab.file("b", "two") });
    const trees = [_]Tree{ .{ .head = head_a, .listing = listing }, .{ .head = head_b, .listing = listing } };
    const view = testView(&.{ "main", "topic" }, &.{ head_a, head_b });

    var cut = view;
    cut.truncated = true;
    try expectUnavailable(null, "limit", try lab.run(cut, &trees, .{}));
    try expectUnavailable(2, "incomplete", try lab.run(testView(&.{ "main", "topic" }, &.{head_a}), &trees, .{}));
    try expectUnavailable(2, "incomplete", try lab.run(testView(&.{ "main", "main" }, &.{ head_a, head_b }), &trees, .{}));
    try expectUnavailable(1, "incomplete", try lab.run(testView(&.{"main"}, &.{"HEAD"}), &trees, .{}));
    try t.expectEqual(0, lab.reads);
    try expectUnavailable(1, "incomplete", try lab.run(testView(&.{"main"}, &.{head_c}), &trees, .{}));

    // Each limit accepts its exact value and refuses one more.
    try lab.save("main", head_a, "a", "12345");
    const exact: Limits = .{ .heads = 2, .tree_bytes = 2 * listing.len, .paths = 4, .edits = 1, .edit_bytes = 5 };
    try expectReady(2, .{ .baseline = 14, .shared = 3, .private = 8, .edits = 5 }, try lab.run(view, &trees, exact));
    inline for (comptime std.meta.fieldNames(Limits)) |name| {
        var small = exact;
        @field(small, name) -= 1;
        try expectUnavailable(2, "limit", try lab.run(view, &trees, small));
    }

    // Stale edits stop the measurement before Git is read.
    try lab.save("topic", head_a, "a", "old");
    try expectUnavailable(2, "stale_edits", try lab.run(view, &trees, .{}));
    try t.expectEqual(0, lab.reads);

    // An edit whose file is gone cannot be placed.
    try lab.db.exec("DELETE FROM grove_edits");
    try lab.save("main", head_a, "gone", "body");
    try expectUnavailable(2, "incomplete", try lab.run(view, &trees, .{}));
    try lab.db.exec("DROP TABLE grove_edits");
    try expectUnavailable(2, "incomplete", try lab.run(view, &trees, .{}));
}

test "unit: storage refuses a listing that Git would not print" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    const good = try lab.file("a", "one");
    const cases = [_]struct { reason: Str, listing: Str }{
        .{ .reason = "missing", .listing = try fmt(lab.a, "100644 blob {s}     BAD\ta\x00", .{head_a}) },
        .{ .reason = "limit", .listing = try fmt(lab.a, "100644 blob {s} 18446744073709551616\ta\x00", .{head_a}) },
        .{ .reason = "limit", .listing = try fmt(lab.a, "100644 blob {s} 18446744073709551615\ta\x00100644 blob {s} 1\tb\x00", .{ head_a, head_b }) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s} 1\ta\x00100644 blob {s} 2\tb\x00", .{ head_a, head_a }) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s} 1_0\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s} -\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s} 1\t\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s}\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "100644 blob {s} 1 1\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "040000 tree {s} -\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try fmt(lab.a, "160000 blob {s} 1\ta\x00", .{head_a}) },
        .{ .reason = "incomplete", .listing = try lab.record("100644", 64, "a", "one") },
        .{ .reason = "incomplete", .listing = good[0 .. good.len - 1] },
        .{ .reason = "incomplete", .listing = try lab.join(&.{ good, good }) },
        .{ .reason = "incomplete", .listing = try lab.join(&.{ try lab.file("b", "two"), good }) },
        .{ .reason = "incomplete", .listing = "\x00" },
    };
    for (cases, 0..) |case, i| {
        errdefer std.debug.print("storage listing {d}\n", .{i});
        const trees = [_]Tree{.{ .head = head_a, .listing = case.listing }};
        try expectUnavailable(1, case.reason, try lab.run(testView(&.{"main"}, &.{head_a}), &trees, .{}));
    }
}

test "unit: storage through the Git reader fails closed" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    // The empty repository name is refused before a process can start.
    try expectReady(0, .{ .baseline = 0, .shared = 0, .private = 0 }, try measure(lab.db, t.io, "", testView(&.{}, &.{})));
    try expectUnavailable(1, "incomplete", try measure(lab.db, t.io, "", testView(&.{"main"}, &.{head_a})));
    try t.expectError(error.OutOfMemory, reasonFor(error.OutOfMemory));
    try t.expectError(error.Canceled, reasonFor(error.Canceled));
}

/// A fixed sequence, so a failing round can be run again.
fn roll(seed: *u64, end: usize) usize {
    seed.* ^= seed.* << 13;
    seed.* ^= seed.* >> 7;
    seed.* ^= seed.* << 17;
    return @intCast(seed.* % end);
}

test "unit: storage agrees with full copies of every view" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    var lab = try Lab.init(arena.allocator());
    defer lab.db.deinit();
    const heads = [_]Str{ head_a, head_b, head_c };
    const names = [_]Str{ "main", "one", "two", "three" };
    const paths = [_]Str{ "a", "a.b", "a/b", "b", "c" };
    const bodies = [_]Str{ "", "x", "yy", "zzzz\n" };
    const absent = bodies.len;

    var seed: u64 = 3187;
    for (0..300) |round| {
        errdefer std.debug.print("storage round {d}\n", .{round});
        try lab.db.exec("DELETE FROM grove_edits");
        var contents: [heads.len][paths.len]usize = undefined;
        var trees: [heads.len]Tree = undefined;
        for (&contents, &trees, heads) |*content, *tree, head| {
            var listing: Str = "";
            for (content, paths) |*body, path| {
                body.* = roll(&seed, bodies.len + 1);
                if (body.* != absent) listing = try lab.join(&.{ listing, try lab.file(path, bodies[body.*]) });
            }
            tree.* = .{ .head = head, .listing = listing };
        }

        // The last view is the detached HEAD.
        var shown: [names.len + 1]usize = undefined;
        for (&shown) |*tip| tip.* = roll(&seed, heads.len);
        var tips: [names.len]Str = undefined;
        for (&tips, shown[0..names.len]) |*head, tip| head.* = heads[tip];
        var view = testView(&names, &tips);
        const detached = roll(&seed, 2) == 1;
        if (detached) {
            view.branch = "";
            view.head = heads[shown[names.len]];
        }
        const views = names.len + @intFromBool(detached);

        var want: Sizes = .{ .baseline = 0, .shared = 0, .private = 0 };
        var holders: [bodies.len][names.len + 1]bool = @splat(@splat(false));
        for (shown[0..views], 0..) |tip, id| {
            for (contents[tip], paths) |committed, path| {
                if (committed == absent) continue;
                var body = committed;
                if (id < names.len and roll(&seed, 3) == 0) {
                    body = roll(&seed, bodies.len);
                    try lab.save(names[id], heads[tip], path, bodies[body]);
                    want.edits += bodies[body].len;
                }
                want.baseline += bodies[body].len;
                holders[body][id] = true;
            }
        }
        for (holders, bodies) |held, body| {
            var count: usize = 0;
            for (held) |yes| count += @intFromBool(yes);
            if (count == 1) want.private += body.len;
            if (count > 1) want.shared += body.len;
        }
        try expectReady(views, want, try lab.run(view, &trees, .{}));
    }
}
