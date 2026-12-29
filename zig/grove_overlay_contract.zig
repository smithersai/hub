//! Compares `grove_overlay.zig` on real SQLite with the Lean model in
//! `formal/HubFormal/GroveOverlay.lean`. `formal/GroveOverlayCases.lean` prints
//! the table and describes its format. The table tries every action in every
//! state that the actions can reach, so it covers histories of any length over
//! those actions.
const std = @import("std");
const h = @import("common.zig");
const overlay = @import("grove_overlay.zig");
const Str = h.Str;
const eq = h.eq;
const fmt = std.fmt.allocPrint;
const t = std.testing;

// The table names these values by index. The last head and path are invalid.
const oid_a: [40]u8 = @splat('a');
const oid_b: [40]u8 = @splat('b');
const branches = [_]Str{ "main", "Main" };
const heads = [_]Str{ &oid_a, &oid_b, "HEAD" };
const paths = [_]Str{ "A", "a", ".git" };
const texts = [_]Str{ "", "x", "yy" };

/// Edits that fill `main` before the first action.
const Seeds = struct { count: usize, size: usize, last: usize };

const State = struct {
    /// Null for the first state.
    parent: ?usize,
    via: usize,
    rows: Str,
    seen: Str,
    steps: []const Str,
};

fn words(a: h.Allocator, line: Str) ![]const Str {
    var out: std.ArrayList(Str) = .empty;
    var parts = std.mem.splitScalar(u8, line, ' ');
    while (parts.next()) |part| try out.append(a, part);
    return out.items;
}

fn number(text: Str) !usize {
    return std.fmt.parseInt(usize, text, 10);
}

fn index(list: []const Str, item: Str) !u8 {
    for (list, 0..) |value, i| if (eq(value, item)) return '0' + @as(u8, @intCast(i));
    return error.UnknownValue;
}

fn parseState(a: h.Allocator, line: Str, actions: usize) !State {
    const fields = try words(a, line);
    if (fields.len != 4 + actions) return error.BadTable;
    const first = eq(fields[0], "-");
    return .{
        .parent = if (first) null else try number(fields[0]),
        .via = if (first) 0 else try number(fields[1]),
        .rows = fields[2],
        .seen = fields[3],
        .steps = fields[4..],
    };
}

/// Runs one action and returns its answer as the table writes it.
fn apply(db: h.Db, action: Str) !u8 {
    const branch = branches[action[1] - '0'];
    if (action[0] == 'd') {
        try overlay.discard(db, branch, paths[action[2] - '0']);
        return 'k';
    }
    const head = heads[action[2] - '0'];
    const path = paths[action[3] - '0'];
    const original = texts[action[4] - '0'];
    const body = texts[action[5] - '0'];
    overlay.edit(db, branch, head, path, original, body) catch |err| switch (err) {
        error.invalid_request, error.unsupported_path => return 'i',
        error.edits_stale => return 's',
        error.push_too_large => return 'f',
        else => return err,
    };
    return 'k';
}

/// Reaches a state through the shortest history that leads to it.
fn replay(db: h.Db, actions: []const Str, states: []const State, id: usize) anyerror!void {
    const parent = states[id].parent orelse return;
    if (parent >= id) return error.BadTable;
    try replay(db, actions, states, parent);
    try t.expectEqual(@as(u8, 'k'), try apply(db, actions[states[id].via]));
}

/// The same rows as an export, without the seeds. Their bodies are too large to
/// copy after every action.
fn unseeded(db: h.Db, branch: Str) ![]const overlay.Change {
    const rows = try db.query("SELECT path,base,original,body FROM grove_edits WHERE branch=? AND path<'z' ORDER BY path", .{branch});
    defer rows.deinit();
    var changes: std.ArrayList(overlay.Change) = .empty;
    while (try rows.next()) try changes.append(db.a, .{
        .path = try rows.copy(0),
        .base = try rows.copy(1),
        .original = try rows.copy(2),
        .body = try rows.copy(3),
    });
    return changes.items;
}

/// Every edit as the table writes it. Triggers guard the seed rows and the
/// totals catch extra rows and mistakes in the space charged.
fn stored(db: h.Db, seeds: Seeds) !Str {
    var out: std.ArrayList(u8) = .empty;
    var count = seeds.count;
    var bytes: usize = if (seeds.count == 0) 0 else (seeds.count - 1) * seeds.size + seeds.last;
    for (branches) |branch| {
        const changes = if (seeds.count == 0) try overlay.exportChanges(db, branch) else try unseeded(db, branch);
        for (changes) |change| {
            if (out.items.len != 0) try out.append(db.a, ',');
            try out.appendSlice(db.a, &.{
                try index(&branches, branch),
                try index(&paths, change.path),
                try index(&heads, change.base),
                try index(&texts, change.original),
                try index(&texts, change.body),
            });
            count += 1;
            bytes += change.original.len + change.body.len;
        }
    }
    const rows = try db.query("SELECT count(*),coalesce(sum(length(original)+length(body)),0) FROM grove_edits", .{});
    defer rows.deinit();
    try t.expect(try rows.next());
    try t.expectEqual(@as(i64, @intCast(count)), rows.int(0));
    try t.expectEqual(@as(i64, @intCast(bytes)), rows.int(1));
    return if (out.items.len == 0) "-" else out.items;
}

fn bit(value: bool) u8 {
    return if (value) '1' else '0';
}

/// What `dirty`, `stale` and `read` report, as the table writes it.
fn seen(db: h.Db) !Str {
    var out: std.ArrayList(u8) = .empty;
    for (branches) |branch| {
        try out.append(db.a, bit(try overlay.dirty(db, branch)));
        for (heads[0..2]) |head| {
            try out.append(db.a, bit(try overlay.stale(db, branch, head)));
            for (paths[0..2]) |path| {
                const text = overlay.read(db, branch, head, path) catch |err| switch (err) {
                    error.edits_stale => {
                        try out.append(db.a, 's');
                        continue;
                    },
                    else => return err,
                };
                try out.append(db.a, if (text) |body| try index(&texts, body) else '-');
            }
        }
    }
    return out.items;
}

fn checkWorld(a: h.Allocator, actions: []const Str, seeds: Seeds, states: []const State) !void {
    const db = try h.Db.open(a, ":memory:");
    defer db.deinit();
    try overlay.init(db);
    const filler = try a.alloc(u8, seeds.size);
    @memset(filler, 'x');
    for (0..seeds.count) |i| {
        const body = if (i + 1 == seeds.count) filler[0..seeds.last] else filler;
        try overlay.edit(db, branches[0], heads[0], try fmt(a, "z{d}", .{i}), "", body);
    }
    // A count and byte sum alone would miss a same-size overwrite.
    try db.exec(
        \\CREATE TEMP TRIGGER seed_update BEFORE UPDATE ON grove_edits
        \\  WHEN OLD.path GLOB 'z*' OR NEW.path GLOB 'z*' BEGIN SELECT RAISE(ABORT,'seed updated'); END;
        \\CREATE TEMP TRIGGER seed_delete BEFORE DELETE ON grove_edits
        \\  WHEN OLD.path GLOB 'z*' BEGIN SELECT RAISE(ABORT,'seed deleted'); END;
        \\CREATE TEMP TRIGGER seed_insert BEFORE INSERT ON grove_edits
        \\  WHEN NEW.path GLOB 'z*' BEGIN SELECT RAISE(ABORT,'seed replaced'); END;
    );

    for (states, 0..) |state, id| {
        errdefer std.debug.print("overlay state {d} with {d} seeds\n", .{ id, seeds.count });
        try db.exec("SAVEPOINT history");
        try replay(db, actions, states, id);
        try t.expectEqualStrings(state.rows, try stored(db, seeds));
        try t.expectEqualStrings(state.seen, try seen(db));
        for (actions, state.steps) |action, step| {
            errdefer std.debug.print("overlay action {s}, expected {s}\n", .{ action, step });
            const target = try number(step[1..]);
            if (target >= states.len) return error.BadTable;
            try db.exec("SAVEPOINT action");
            try t.expectEqual(step[0], try apply(db, action));
            try t.expectEqualStrings(states[target].rows, try stored(db, seeds));
            try db.exec("ROLLBACK TO action; RELEASE action");
        }
        try db.exec("ROLLBACK TO history; RELEASE history");
    }
}

test "every reachable overlay state and answer matches the Lean model" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var lines = std.mem.splitScalar(u8, @embedFile("grove_overlay_cases.txt"), '\n');
    const limits = try fmt(a, "limits {d} {d}", .{ overlay.limits.files, overlay.limits.branchBytes });
    try t.expectEqualStrings(limits, lines.next() orelse return error.BadTable);
    const names = try words(a, lines.next() orelse return error.BadTable);
    try t.expectEqualStrings("actions", names[0]);
    const actions = names[1..];

    try t.expectEqual(21, actions.len);
    var worlds: usize = 0;
    var transitions: usize = 0;
    while (lines.next()) |line| {
        if (line.len == 0) break;
        const header = try words(a, line);
        if (header.len != 4 or !eq(header[0], "world")) return error.BadTable;
        const seeds: Seeds = .{
            .count = try number(header[1]),
            .size = try number(header[2]),
            .last = try number(header[3]),
        };
        var states: std.ArrayList(State) = .empty;
        while (lines.next()) |row| {
            if (row.len == 0) break;
            try states.append(a, try parseState(a, row, actions.len));
        }
        try t.expect(states.items.len > 1);
        try checkWorld(a, actions, seeds, states.items);
        transitions += states.items.len * actions.len;
        worlds += 1;
    }
    try t.expectEqual(@as(usize, 3), worlds);
    try t.expectEqual(7875, transitions);
    try t.expectEqualStrings("", lines.rest());
}
