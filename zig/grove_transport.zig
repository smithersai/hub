//! Both transports pin a repository outside the client's request.
//! An MCP connection is always an agent and cannot approve itself.
const std = @import("std");
const h = @import("common.zig");
const core = @import("grove.zig");
const Str = h.Str;
const eq = h.eq;
const A = h.Allocator;
const Io = std.Io;
const V = h.Value;

pub fn serve(io: Io, repo: Str, port: u16, owner: Str, out: *Io.Writer) !void {
    if (owner.len < 32 or std.mem.startsWith(u8, owner, "grove_")) return error.InvalidOwnerToken;
    const addr = try Io.net.IpAddress.parse("127.0.0.1", port);
    var listener = try addr.listen(io, .{ .reuse_address = true });
    defer listener.deinit(io);
    try std.json.Stringify.value(.{ .ready = true, .port = listener.socket.address.getPort() }, .{}, out);
    try out.writeByte('\n');
    try out.flush();
    var group: Io.Group = .init;
    defer group.cancel(io);
    var slots: Io.Semaphore = .{ .permits = 8 };
    while (true) {
        try slots.wait(io);
        const stream = try listener.accept(io);
        errdefer stream.close(io);
        try group.concurrent(io, connection, .{ io, repo, owner, stream, &slots });
    }
}

fn connection(io: Io, repo: Str, owner: Str, stream: Io.net.Stream, slots: *Io.Semaphore) void {
    defer slots.post(io);
    defer stream.close(io);
    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var input_buf: [16384]u8 = undefined;
    var output_buf: [16384]u8 = undefined;
    var input = stream.reader(io, &input_buf);
    var output = stream.writer(io, &output_buf);
    var server = std.http.Server.init(&input.interface, &output.interface);
    var req = server.receiveHead() catch return;
    const result = handle(io, a, repo, owner, &req) catch |err| {
        const body = core.failure(a, err) catch return;
        const status: std.http.Status = switch (err) {
            error.unauthenticated => .unauthorized,
            error.forbidden, error.wrong_project, error.account_forbidden => .forbidden,
            error.stale_version, error.stale_head, error.edits_stale, error.conflict => .conflict,
            error.object_not_found => .not_found,
            error.busy, error.storage_unavailable, error.storage_open_failed, error.storage_read_only, error.storage_full, error.storage_io, error.corrupt_object => .service_unavailable,
            else => .bad_request,
        };
        return respond(&req, status, body);
    };
    respond(&req, .ok, result);
}

fn respond(req: *std.http.Server.Request, status: std.http.Status, body: Str) void {
    req.respond(body, .{ .status = status, .keep_alive = false, .extra_headers = &.{
        .{ .name = "content-type", .value = "application/json" },
        .{ .name = "cache-control", .value = "no-store" },
    } }) catch return;
}
fn handle(io: Io, a: A, repo: Str, owner: Str, req: *std.http.Server.Request) !Str {
    if (req.head.method != .POST or !eq(req.head.target, "/v1/action")) return error.object_not_found;
    var auth: ?Str = null;
    var it = req.iterateHeaders();
    while (it.next()) |header| {
        if (std.ascii.eqlIgnoreCase(header.name, "origin")) return error.forbidden;
        if (std.ascii.eqlIgnoreCase(header.name, "authorization")) {
            if (auth != null or !std.mem.startsWith(u8, header.value, "Bearer ")) return error.unauthenticated;
            auth = try a.dupe(u8, header.value[7..]);
        }
    }
    const token = auth orelse return error.unauthenticated;
    var rb: [8192]u8 = undefined;
    const reader = try req.readerExpectContinue(&rb);
    const raw = try reader.allocRemaining(a, .limited(2 << 20));
    const hash = std.crypto.hash.sha2.Sha256;
    var expected: [32]u8 = undefined;
    var actual: [32]u8 = undefined;
    hash.hash(owner, &expected, .{});
    hash.hash(token, &actual, .{});
    return core.dispatch(a, io, raw, repo, if (std.crypto.timing_safe.eql([32]u8, actual, expected)) null else token);
}

pub fn mcp(io: Io, a: A, repo: Str, token: Str, out: *Io.Writer) !void {
    if (token.len == 0) return error.AgentTokenRequired;
    const buf = try a.alloc(u8, 2 << 20);
    var input = Io.File.stdin().reader(io, buf);
    while (try input.interface.takeDelimiter('\n')) |line| {
        var frame = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer frame.deinit();
        const temp = frame.allocator();
        const r = std.json.parseFromSliceLeaky(V, temp, line, .{}) catch continue;
        if (r != .object) continue;
        const id = r.object.get("id") orelse continue;
        const result = rpc(io, temp, repo, token, r, id) catch |err| try std.json.Stringify.valueAlloc(temp, .{ .jsonrpc = "2.0", .id = id, .@"error" = .{ .code = @as(i32, if (err == error.unknown_method) -32601 else -32602), .message = @errorName(err) } }, .{});
        try out.print("{s}\n", .{result});
        try out.flush();
    }
}
fn reply(a: A, id: V, data: anytype) !Str {
    return std.json.Stringify.valueAlloc(a, .{ .jsonrpc = "2.0", .id = id, .result = data }, .{});
}
fn field(obj: V, name: Str) !V {
    if (obj != .object) return error.invalid_params;
    return obj.object.get(name) orelse return error.invalid_params;
}
fn string(obj: V, name: Str) !Str {
    const v = try field(obj, name);
    if (v != .string) return error.invalid_params;
    return v.string;
}
fn rpc(io: Io, a: A, repo: Str, token: Str, r: V, id: V) !Str {
    const method = try string(r, "method");
    if (eq(method, "initialize")) return reply(a, id, .{ .protocolVersion = "2025-06-18", .capabilities = .{ .tools = V{ .object = .empty } }, .serverInfo = .{ .name = "grove", .version = "0.1.0" } });
    if (eq(method, "ping")) return reply(a, id, V{ .object = .empty });
    if (eq(method, "tools/list")) return reply(a, id, .{ .tools = .{.{
        .name = "grove_action",
        .description = "Inspect with state. storage returns logical used and saved bytes across local branch views compared with full copies. Disk bytes are unknown. Check status before using numbers. dialog {dialog:storage} opens details. tab {tab:code|issues|changes|runs|chat}, open {path}, branch {branch}, search {query}, select or toggle {selected:issue number}, scroll {scroll}, dialog {dialog}, draft or issue {title,body}, comment {selected,body}, chat {body}, edit {path,head,body}, discard {path}, export, run_changes {id}. Optional expected_version prevents stale writes.",
        .inputSchema = .{ .type = "object", .properties = .{ .action = .{ .type = "string", .@"enum" = core.actions } }, .required = .{"action"}, .additionalProperties = true },
    }} });
    if (!eq(method, "tools/call")) return error.unknown_method;
    const params = try field(r, "params");
    if (!eq(try string(params, "name"), "grove_action")) return error.invalid_params;
    const args = try field(params, "arguments");
    var failed = false;
    const data = core.dispatch(a, io, try std.json.Stringify.valueAlloc(a, args, .{}), repo, token) catch |err| blk: {
        failed = true;
        break :blk try core.failure(a, err);
    };
    return reply(a, id, .{ .isError = failed, .content = .{.{ .type = "text", .text = data }} });
}
