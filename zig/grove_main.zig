//! Local owner CLI. Paired callers have a narrower capability via GROVE_AGENT_TOKEN.
const std = @import("std");
const core = @import("grove.zig");
const h = @import("common.zig");
const transports = @import("grove_transport.zig");
const Str = h.Str;
const eq = h.eq;
const Value = h.Value;
const usage =
    \\grove ACTION [--repo PATH] [--FIELD VALUE ...]
    \\grove state | branch --branch NAME | open --path FILE | tab --tab issues
    \\grove storage | dialog --dialog storage   (logical bytes across local branch views)
    \\grove issue --title TITLE --body TEXT | comment --selected ID --body TEXT
    \\grove pair | connect --code CODE --name NAME | approve --code CODE | revoke --id ID
    \\grove run --command 'make test' [--branch NAME] [--location local|cloudflare]
    \\grove run_changes --id ID | export | sync --enabled true|false | watch
    \\grove api --repo PATH   (one JSON action on stdin)
    \\grove serve --repo PATH [--port 7790]   (requires GROVE_API_TOKEN)
    \\grove mcp --repo PATH   (stdio, requires GROVE_AGENT_TOKEN)
    \\
;

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    const a = init.arena.allocator();
    const args = try init.minimal.args.toSlice(a);
    var buf: [16384]u8 = undefined;
    var writer = std.Io.File.stdout().writer(io, &buf);
    const out = &writer.interface;
    if (args.len < 2 or eq(args[1], "--help") or eq(args[1], "help")) {
        try out.writeAll(usage);
        return out.flush();
    }
    const action = args[1];
    var repo: Str = ".";
    var request = Value{ .object = .empty };
    try request.object.put(a, "action", .{ .string = action });
    var i: usize = 2;
    var port: u16 = 7790;
    while (i < args.len) : (i += 2) {
        const flag = args[i];
        if (!std.mem.startsWith(u8, flag, "--") or i + 1 >= args.len) return error.ExpectedFlagAndValue;
        const key = flag[2..];
        const val = args[i + 1];
        if (eq(key, "repo")) {
            repo = val;
            continue;
        }
        if (eq(key, "port")) {
            port = try std.fmt.parseInt(u16, val, 10);
            continue;
        }
        if (request.object.contains(key)) return error.DuplicateFlag;
        const value: Value = if (eq(key, "enabled"))
            .{ .bool = if (eq(val, "true")) true else if (eq(val, "false")) false else return error.InvalidBoolean }
        else if (eq(key, "expected_version") or eq(key, "version") or eq(key, "selected") or eq(key, "scroll") or (eq(key, "id") and eq(action, "run_changes")))
            .{ .integer = try std.fmt.parseInt(i64, val, 10) }
        else
            .{ .string = val };
        try request.object.put(a, key, value);
    }
    const path = try std.Io.Dir.cwd().realPathFileAlloc(io, repo, a);
    const token = init.environ_map.get("GROVE_AGENT_TOKEN");
    if (eq(action, "mcp")) return transports.mcp(io, a, path, token orelse return error.AgentTokenRequired, out);
    if (eq(action, "serve")) {
        if (token != null) return error.OwnerRequired;
        return transports.serve(io, path, port, init.environ_map.get("GROVE_API_TOKEN") orelse return error.OwnerTokenRequired, out);
    }
    if (eq(action, "watch")) {
        if (token != null) return error.OwnerRequired;
        while (true) {
            var frame = std.heap.ArenaAllocator.init(std.heap.c_allocator);
            defer frame.deinit();
            const msg = core.dispatch(frame.allocator(), io, "{\"action\":\"sync_tick\"}", path, null) catch |err| try core.failure(frame.allocator(), err);
            try out.print("{s}\n", .{msg});
            try out.flush();
            try std.Io.sleep(io, .fromSeconds(30), .awake);
        }
    }
    var inbuf: [8192]u8 = undefined;
    var reader = std.Io.File.stdin().reader(io, &inbuf);
    const raw = if (eq(action, "api")) try reader.interface.allocRemaining(a, .limited(2 << 20)) else try std.json.Stringify.valueAlloc(a, request, .{});
    var failed = false;
    const response = core.dispatch(a, io, raw, path, token) catch |err| blk: {
        failed = true;
        break :blk try core.failure(a, err);
    };
    try out.print("{s}\n", .{response});
    try out.flush();
    if (failed) std.process.exit(1);
}
test {
    _ = core;
    _ = transports;
    _ = @import("grove_cost.zig");
    _ = @import("grove_overlay_contract.zig");
    _ = @import("grove_state_fuzz.zig");
}

// Compare the formatted, top-level test declarations with the compiler's
// actual test list. A new file with no import must fail the normal suite.
test "all named Grove unit tests are present in the binary" {
    const t = std.testing;
    const dir = try std.Io.Dir.cwd().openDir(t.io, "zig", .{ .iterate = true });
    defer dir.close(t.io);
    var files = dir.iterate();
    var checked: usize = 0;
    while (try files.next(t.io)) |entry| {
        if (!std.mem.startsWith(u8, entry.name, "grove") or !std.mem.endsWith(u8, entry.name, ".zig")) continue;
        const source = try dir.readFileAlloc(t.io, entry.name, t.allocator, .limited(4 << 20));
        defer t.allocator.free(source);
        var lines = std.mem.splitScalar(u8, source, '\n');
        while (lines.next()) |line| {
            if (!std.mem.startsWith(u8, line, "test \"")) continue;
            const end = std.mem.findScalarLast(u8, line, '"') orelse return error.MalformedTest;
            const name = try std.zig.string_literal.parseAlloc(t.allocator, line[5 .. end + 1]);
            defer t.allocator.free(name);
            const stem = entry.name[0 .. entry.name.len - ".zig".len];
            const expected = try std.fmt.allocPrint(t.allocator, "{s}.test.{s}", .{ stem, name });
            defer t.allocator.free(expected);
            for (@import("builtin").test_functions) |item| {
                if (std.mem.eql(u8, item.name, expected)) break;
            } else {
                std.debug.print("Test missing from test-grove: {s}\n", .{expected});
                return error.UnregisteredTest;
            }
            checked += 1;
        }
    }
    try t.expect(checked != 0);
}
