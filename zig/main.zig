const std = @import("std");
const Io = std.Io;
const h = @import("common.zig");
const auth = @import("auth.zig");
const fs = @import("fs.zig");
const snapshot = @import("snapshot.zig");
const wire = @import("wire.zig");
const Str = h.Str;
const eq = h.eq;

const Settings = struct {
    dir: Str = "./.hub-zig",
    host: Str = "127.0.0.1",
    port: u16 = 7780,
    secret: ?Str = null,
    unsigned: bool = false,
    log: bool = false,
    create: ?Str = null,
    owner: Str = "",
    grant: ?[]const Str = null,
    sync: ?[]const Str = null,
    expected: ?Str = null,
    revoke: ?[]const Str = null,

    fn parse(args: []const Str, env: ?Str) !Settings {
        var result: Settings = .{ .secret = env };
        var i: usize = 1;
        while (i < args.len) : (i += 1) {
            const key = args[i];
            if (eq(key, "--dev-unsigned")) {
                result.unsigned = true;
            } else if (eq(key, "--request-log")) {
                result.log = true;
            } else {
                i += 1;
                if (i >= args.len or std.mem.startsWith(u8, args[i], "--")) return error.MissingValue;
                const value = args[i];
                if (eq(key, "--secret")) {
                    result.secret = value;
                } else if (eq(key, "--host")) {
                    result.host = value;
                } else if (eq(key, "--port")) {
                    result.port = try std.fmt.parseUnsigned(u16, value, 10);
                } else if (eq(key, "--dir")) {
                    result.dir = value;
                } else if (eq(key, "--create-snapshot")) {
                    result.create = value;
                } else if (eq(key, "--owner")) {
                    result.owner = value;
                } else if (eq(key, "--sync-from") and i + 2 < args.len) {
                    result.sync = args[i..][0..3];
                    i += 2;
                } else if (eq(key, "--expected-head")) {
                    result.expected = value;
                } else if (eq(key, "--revoke-role") and i + 1 < args.len) {
                    result.revoke = args[i..][0..2];
                    i += 1;
                } else if (eq(key, "--grant-role") and i + 2 < args.len) {
                    result.grant = args[i..][0..3];
                    i += 2;
                } else return error.UnknownOption;
            }
        }
        if (result.secret) |secret| {
            if (secret.len < 16) return error.SecretTooShort;
        } else if (!result.unsigned) return error.AuthenticationRequired;
        if ((result.create != null or result.grant != null or result.sync != null or result.revoke != null) and !auth.name(result.owner)) return error.OwnerRequired;
        return result;
    }
};

pub fn main(init: std.process.Init) !void {
    const a = init.arena.allocator();
    const io = init.io;
    const args = try init.minimal.args.toSlice(a);
    var buf: [4096]u8 = undefined;
    var out = Io.File.stdout().writer(io, &buf);
    if (args.len == 2 and (eq(args[1], "--help") or eq(args[1], "-h"))) {
        try out.interface.writeAll(
            \\smithers-hub [--dir PATH] [--host IP] [--port NUMBER] [--request-log]
            \\             (--secret VALUE | SMITHERS_HUB_AUTH_SECRET in environment | --dev-unsigned)
            \\             [--owner ACTOR --create-snapshot ORG/NAME]
            \\             [--owner ACTOR --grant-role ORG/NAME ACTOR ROLE]
            \\             [--owner ACTOR --revoke-role ORG/NAME ACTOR]
            \\             [--owner ACTOR --sync-from URL ORG/NAME REF [--expected-head COMMIT]]
            \\The signing secret must be at least 16 bytes. Use unsigned mode only for local development.
            \\
        );
        return out.interface.flush();
    }
    const config = try Settings.parse(args, init.environ_map.get("SMITHERS_HUB_AUTH_SECRET"));
    try Io.Dir.cwd().createDirPath(io, config.dir);
    const path = try std.fmt.allocPrint(a, "{s}/hub-zig.db", .{config.dir});
    const db = try h.Db.open(a, path);
    defer db.deinit();
    try db.exec(fs.schema);
    try db.exec(snapshot.schema);
    if (config.create != null or config.grant != null or config.revoke != null) {
        var r: h.Request = .{ .db = db, .a = a, .now = now(io), .actor = config.owner, .method = .POST };
        try db.exec("BEGIN IMMEDIATE");
        errdefer db.exec("ROLLBACK") catch |err| std.log.err("rollback failed: {t}", .{err});
        if (config.create) |project| try snapshot.create(&r, project);
        if (config.grant) |fields| try snapshot.grantRole(&r, fields[0], fields[1], fields[2]);
        if (config.revoke) |fields| try snapshot.revokeRole(&r, fields[0], fields[1]);
        try db.exec("COMMIT");
    }

    if (config.sync) |fields| {
        const token = init.environ_map.get("SMITHERS_HUB_PEER_TOKEN");
        if (token == null and !config.unsigned) return error.PeerTokenRequired;
        var r: h.Request = .{ .db = db, .a = a, .now = now(io), .actor = config.owner, .method = .GET };
        try snapshot.syncHttp(&r, io, fields[0], fields[1], fields[2], token, config.expected);
    }

    var server: Server = .{ .config = config, .db = db, .io = io };
    var group: Io.Group = .init;
    defer group.cancel(io);
    try server.sweep();
    try group.concurrent(io, Server.schedule, .{&server});
    const address = try Io.net.IpAddress.parse(config.host, config.port);
    var listener = try address.listen(io, .{ .reuse_address = true });
    defer listener.deinit(io);
    const bound = listener.socket.address;
    const url = try std.fmt.allocPrint(a, "http://{f}", .{bound});
    try std.json.Stringify.value(.{ .ready = true, .url = url, .port = bound.getPort(), .dataDir = config.dir }, .{}, &out.interface);
    try out.interface.writeByte('\n');
    try out.interface.flush();

    while (true) {
        try server.slots.wait(io);
        const stream = try listener.accept(io);
        errdefer stream.close(io);
        try group.concurrent(io, Server.connection, .{ &server, stream });
    }
}

fn now(io: Io) i64 {
    return Io.Timestamp.now(io, .real).toMilliseconds();
}

const Server = struct {
    io: Io,
    db: h.Db,
    config: Settings,
    // Reserve four upload slots before any read (4 * 32 MiB for Git).
    // The second limit is exclusive: only one unpack/batch owns SQLite.
    slots: Io.Semaphore = .{ .permits = 4 },
    lock: Io.Mutex = .init,

    fn schedule(s: *Server) void {
        while (true) {
            Io.sleep(s.io, .fromSeconds(21600), .awake) catch return;
            s.sweep() catch |err| std.log.err("collection failed: {t}", .{err});
        }
    }

    fn sweep(s: *Server) !void {
        const time = now(s.io);
        try s.lock.lock(s.io);
        defer s.lock.unlock(s.io);
        var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer arena.deinit();
        const db = h.Db{ .conn = s.db.conn, .a = arena.allocator() };
        var ids: std.ArrayList(Str) = .empty;
        {
            const due = try db.query(
                \\SELECT project FROM trash WHERE expires<=?1
                \\UNION SELECT project FROM grants WHERE at<=?2
                \\UNION SELECT project FROM parts WHERE at<=?2
            , .{ time, time - 86400000 });
            defer due.deinit();
            while (try due.next()) try ids.append(db.a, try due.copy(0));
        }
        for (ids.items) |project| {
            var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
            defer scratch.deinit();
            const a = scratch.allocator();
            var r: h.Request = .{ .a = a, .db = .{ .a = a, .conn = db.conn }, .now = time, .method = .DELETE };
            try db.exec("BEGIN IMMEDIATE");
            errdefer db.exec("ROLLBACK") catch |err| std.log.err("rollback failed: {t}", .{err});
            @import("graph.zig").collect(&r, project, null) catch |err| {
                try db.exec("ROLLBACK");
                std.log.err("project collection rolled back: {t}", .{err});
                continue;
            };
            try db.exec("COMMIT");
        }
    }

    fn connection(s: *Server, stream: Io.net.Stream) void {
        defer s.slots.post(s.io);
        defer stream.close(s.io);
        var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer arena.deinit();
        var read_buf: [32768]u8 = undefined;
        var write_buf: [16384]u8 = undefined;
        var input = stream.reader(s.io, &read_buf);
        var output = stream.writer(s.io, &write_buf);
        var http = std.http.Server.init(&input.interface, &output.interface);
        var req = http.receiveHead() catch return;
        const a = arena.allocator();
        var r: h.Request = .{ .a = a, .db = .{ .a = a, .conn = s.db.conn }, .method = req.head.method, .now = now(s.io) };
        const start = r.now;
        const response = s.dispatch(&r, &req) catch |err| failure(&r, err) catch return;
        const ok = send(&r, &req, response);
        if (s.config.log) {
            const event = .{ .event = "hub.request", .method = @tagName(r.method), .route = route(&r), .status = response.status, .durationMs = @max(0, now(s.io) - start), .outcome = if (ok) @as(Str, "finished") else "interrupted", .dropped = 0 };
            const line = std.json.Stringify.valueAlloc(a, event, .{}) catch return;
            std.debug.print("{s}\n", .{line});
        }
    }

    fn dispatch(s: *Server, r: *h.Request, req: *std.http.Server.Request) !h.Response {
        try r.target(req.head.target);
        const p = r.path;
        if (p.len < 2 or !eq(p[0], "v1")) return error.route_not_found;
        var headers: std.ArrayList(std.http.Header) = .empty;
        var iter = req.iterateHeaders();
        while (iter.next()) |header| try headers.append(r.a, .{
            .name = try r.a.dupe(u8, header.name),
            .value = try r.a.dupe(u8, header.value),
        });
        r.headers = headers.items;
        const filesystem = eq(p[1], "fs");
        const git = eq(p[1], "git");
        if (filesystem) {
            if (!eq(r.header("x-sfs-protocol") orelse "1", "1")) {
                try r.detail(.{ .min = 1, .max = 1 });
                return error.protocol_unsupported;
            }
            if (p.len == 2 and r.method == .GET) return r.json(200, .{ .protocol = 1, .minProtocol = 1, .limits = fs.limits });
        }
        if (r.method == .GET and p.len == 2 and eq(p[1], "health")) return r.json(200, .{ .ok = true, .service = "smithers-hub" });
        const public = r.method == .GET and eq(p[1], "stores");
        if (!public) try auth.authenticate(r, s.config.secret, s.config.unsigned);
        const max: usize = if (git or (filesystem and p.len == 6 and eq(p[5], "packs"))) fs.limits.packBytes else if (filesystem and p.len == 6 and eq(p[5], "parts")) fs.limits.partBytes else if (!filesystem and p.len == 3 and eq(p[1], "blobs") and r.method == .PUT) 128 << 20 else 4 << 20;
        if (req.head.content_length != null and req.head.transfer_encoding == .chunked) return error.invalid_request;
        if ((req.head.content_length orelse 0) > max) {
            try r.detail(.{ .limit = max, .actual = req.head.content_length });
            return error.pack_too_large;
        }
        if (req.head.content_length != null or req.head.transfer_encoding == .chunked) {
            var body_buf: [8192]u8 = undefined;
            const reader = try req.readerExpectContinue(&body_buf);
            r.body = reader.allocRemaining(r.a, .limited(max)) catch |err| switch (err) {
                error.StreamTooLong => return error.pack_too_large,
                else => return error.invalid_request,
            };
        }

        try s.lock.lock(s.io);
        defer s.lock.unlock(s.io);
        r.now = now(s.io);
        if (!public) try auth.authenticate(r, s.config.secret, s.config.unsigned);
        try r.db.exec("BEGIN IMMEDIATE");
        errdefer r.db.exec("ROLLBACK") catch |err| std.log.err("rollback failed: {t}", .{err});
        const response = if (filesystem) try fs.handle(r) else if (git) try wire.handle(r) else try snapshot.handle(r);
        try r.db.exec(if (response.status < 400) "COMMIT" else "ROLLBACK");
        return response;
    }
};

fn route(r: *h.Request) Str {
    if (r.path.len < 2 or !eq(r.path[0], "v1")) return "other";
    const key = r.path[1];
    for ([_]Str{ "fs", "health", "git" }) |group| if (eq(key, group)) return group;
    return "hub";
}

fn failure(r: *h.Request, err: anyerror) !h.Response {
    const status: u16 = switch (err) {
        error.invalid_request, error.invalid_pack, error.invalid_object, error.unsupported_path => 400,
        error.unauthenticated => 401,
        error.read_only, error.account_forbidden => 403,
        error.project_not_found, error.branch_not_found, error.object_not_found, error.trash_not_found, error.route_not_found => 404,
        error.branch_exists, error.project_exists, error.head_moved, error.objects_missing, error.not_fast_forward, error.default_branch, error.snapshot_project, error.object_collision, error.merge_conflict, error.parts_missing => 409,
        error.pack_too_large, error.object_too_large, error.push_too_large, error.batch_too_large => 413,
        error.range_not_satisfiable => 416,
        error.protocol_unsupported => 426,
        error.busy, error.storage_unavailable => 503,
        else => 500,
    };
    const code = if (status == 500 and err != error.corrupt_object) "internal" else @errorName(err);
    if (!eq(route(r), "fs") and !eq(route(r), "git")) return r.json(status, .{
        .@"error" = code,
        .tag = if (status == 401) @as(Str, "HubAuthError") else "HubStorageError",
    });
    return r.json(status, .{ .@"error" = code, .code = code, .tag = "FsError", .retryable = status == 503, .details = r.details });
}

fn send(r: *h.Request, req: *std.http.Server.Request, response: h.Response) bool {
    var headers: [9]std.http.Header = undefined;
    headers[0] = .{ .name = "content-type", .value = response.mime };
    headers[1] = .{ .name = "cache-control", .value = response.cache };
    var n: usize = 2;
    const additional = [_]?Str{
        if (eq(route(r), "fs")) "1" else null,
        if (eq(route(r), "git") and response.status == 401) "Basic realm=\"Smithers\"" else null,
        response.etag,
        response.sha,
        response.range,
        if (response.sha != null) "bytes" else null,
    };
    for (additional, [_]Str{ "x-sfs-protocol", "www-authenticate", "etag", "x-sfs-sha256", "content-range", "accept-ranges" }) |value, key| {
        if (value) |v| {
            headers[n] = .{ .name = key, .value = v };
            n += 1;
        }
    }
    req.respond(response.body, .{ .status = @fromBackingInt(@as(u10, @intCast(response.status))), .keep_alive = false, .extra_headers = headers[0..n] }) catch return false;
    return true;
}

test {
    _ = h;
    _ = auth;
    _ = fs;
    _ = snapshot;
    _ = wire;
}
