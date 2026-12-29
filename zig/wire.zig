//! Git smart HTTP. Fetch uses protocol v2; receive-pack uses Git's v0
//! command list. No local checkout, Git subprocess, ref files or hooks.
const std = @import("std");
const h = @import("common.zig");
const fs = @import("fs.zig");
const obj = @import("objects.zig");
const graph = @import("graph.zig");
const pack = @import("pack.zig");
const Str = h.Str;
const Req = h.Request;
const eq = h.eq;
const mem = std.mem;
const zero = "0000000000000000000000000000000000000000";
const prefix = "refs/heads/";
const service = "application/x-git-";

const Packets = struct {
    a: h.Allocator,
    bytes: std.ArrayList(u8) = .empty,

    fn raw(w: *Packets, data: Str) !void {
        if (data.len + w.bytes.items.len > fs.limits.packInflatedBytes + (8 << 20)) return error.pack_too_large;
        try w.bytes.appendSlice(w.a, data);
    }
    fn header(w: *Packets, len: usize) !void {
        if (len > 65516) return error.invalid_request;
        var buf: [4]u8 = undefined;
        try w.raw(try std.fmt.bufPrint(&buf, "{x:0>4}", .{len + 4}));
    }
    fn line(w: *Packets, data: Str) !void {
        try w.header(data.len);
        try w.raw(data);
    }
    fn print(w: *Packets, comptime format: Str, args: anytype) !void {
        try w.line(try std.fmt.allocPrint(w.a, format, args));
    }
    fn end(w: *Packets, mime: Str) !h.Response {
        try w.raw("0000");
        return .{ .mime = mime, .body = w.bytes.items };
    }
};

const Input = struct {
    rest: Str,
    fn next(in: *Input) !?Str {
        if (in.rest.len < 4) return error.invalid_request;
        for (in.rest[0..4]) |c| if (!std.ascii.isHex(c)) return error.invalid_request;
        const size = std.fmt.parseUnsigned(usize, in.rest[0..4], 16) catch return error.invalid_request;
        if (size > in.rest.len or size > 65520) return error.invalid_request;
        if (size == 0 or size == 1) {
            in.rest = in.rest[4..];
            return if (size == 0) null else "\x01";
        }
        if (size < 4) return error.invalid_request;
        defer in.rest = in.rest[size..];
        const packet = in.rest[4..size];
        return if (mem.endsWith(u8, packet, "\n")) packet[0 .. packet.len - 1] else packet;
    }
};

fn advertise(r: *Req, p: fs.Project, w: *Packets) !h.Response {
    const selected = r.query("service") orelse return error.invalid_request;
    if (eq(selected, "git-upload-pack")) {
        if (mem.find(u8, r.header("git-protocol") orelse "", "version=2") == null) {
            try w.line("# service=git-upload-pack\n");
            try w.raw("0000");
            try w.line("ERR Git protocol version 2 required.\n");
        } else {
            for ([_]Str{ "version 2\n", "agent=smithers-hub\n", "ls-refs=unborn\n", "fetch=shallow\n", "object-format=sha1\n" }) |line| try w.line(line);
        }
        return w.end(service ++ "upload-pack-advertisement");
    }
    if (!eq(selected, "git-receive-pack")) return error.invalid_request;
    try w.line("# service=git-receive-pack\n");
    try w.raw("0000");
    const rows = try r.db.query("SELECT name,head FROM branches WHERE project=? ORDER BY name", .{p.project});
    defer rows.deinit();
    const caps = "\x00report-status delete-refs ofs-delta object-format=sha1 agent=smithers-hub";
    var first = true;
    while (try rows.next()) {
        try w.print("{s} refs/heads/{s}{s}\n", .{ rows.text(1), rows.text(0), if (first) @as(Str, caps) else "" });
        first = false;
    }
    if (first) try w.line(zero ++ " capabilities^{}" ++ caps ++ "\n");
    return w.end(service ++ "receive-pack-advertisement");
}

fn refs(r: *Req, p: fs.Project, w: *Packets) !h.Response {
    // ref-prefix is only an optimization. All refs in the project are readable.
    const main = try r.db.one("SELECT head FROM branches WHERE project=? AND name=?", .{ p.project, p.defaultBranch });
    try w.print("{s} HEAD symref-target:refs/heads/{s}\n", .{ main orelse "unborn", p.defaultBranch });
    const rows = try r.db.query("SELECT name,head FROM branches WHERE project=? ORDER BY name", .{p.project});
    defer rows.deinit();
    while (try rows.next()) try w.print("{s} refs/heads/{s}\n", .{ rows.text(1), rows.text(0) });
    return w.end(service ++ "upload-pack-result");
}

fn fetch(r: *Req, p: fs.Project, w: *Packets, in: *Input) !h.Response {
    const result = service ++ "upload-pack-result";
    const cmd = try in.next() orelse return error.invalid_request;
    if (eq(cmd, "command=ls-refs")) return refs(r, p, w);
    if (!eq(cmd, "command=fetch")) return error.invalid_request;
    var want: std.ArrayList(Str) = .empty;
    var have: std.ArrayList(Str) = .empty;
    var shallow: std.ArrayList(Str) = .empty;
    var done = false;
    var depth: usize = 0;
    while (try in.next()) |line| {
        if (mem.startsWith(u8, line, "want ")) try want.append(r.a, line[5..]) else if (mem.startsWith(u8, line, "have ")) try have.append(r.a, line[5..]) else if (mem.startsWith(u8, line, "shallow ")) try shallow.append(r.a, line[8..]) else if (mem.startsWith(u8, line, "deepen ")) {
            depth = std.fmt.parseUnsigned(usize, line[7..], 10) catch return error.invalid_request;
            if (depth == 0) return error.invalid_request;
        } else if (mem.startsWith(u8, line, "deepen-")) return error.invalid_request else if (eq(line, "done")) done = true;
        if (want.items.len + have.items.len + shallow.items.len > fs.limits.missingOids) return error.invalid_request;
    }
    if (!done) {
        try w.line("acknowledgments\n");
        var found = false;
        for (have.items) |oid| if (try graph.exists(r, p.project, oid)) {
            try w.print("ACK {s}\n", .{oid});
            found = true;
        };
        if (!found) {
            try w.line("NAK\n");
            return w.end(result);
        }
        try w.line("ready\n");
        try w.raw("0001");
    }
    // Client shallow edges can be absent from its initial list of haves.
    // Keep their parents back until the client explicitly requests depth.
    if (depth == 0) try have.appendSlice(r.a, shallow.items);
    const out = try graph.send(r, p.project, want.items, have.items, depth);
    if (out.shallow.len > 0 or depth != 0) {
        try w.line("shallow-info\n");
        for (out.shallow) |oid| try w.print("shallow {s}\n", .{oid});
        if (depth != 0) for (shallow.items) |oid| {
            if (!obj.valid(oid)) return error.invalid_request;
            for (out.shallow) |edge| {
                if (eq(edge, oid)) break;
            } else if (try graph.exists(r, p.project, oid)) try w.print("unshallow {s}\n", .{oid});
        };
        try w.raw("0001");
    }
    try w.line("packfile\n");
    var data = out.bytes;
    while (data.len > 0) {
        const n = @min(65515, data.len);
        try w.header(n + 1);
        try w.raw("\x01");
        try w.raw(data[0..n]);
        data = data[n..];
    }
    return w.end(result);
}

const Command = struct { old: Str, new: Str, ref: Str };

fn apply(r: *Req, p: fs.Project, cmd: Command, shallow: bool) !void {
    if (!mem.startsWith(u8, cmd.ref, prefix)) return error.branches_only;
    const name = cmd.ref[prefix.len..];
    if (eq(cmd.new, zero)) {
        _ = try fs.remove(r, p, name, cmd.old);
    } else {
        _ = try fs.push(r, p, name, if (eq(cmd.old, zero)) null else cmd.old, cmd.new, true, shallow);
    }
}

fn receive(r: *Req, p: fs.Project, w: *Packets, in: *Input) !h.Response {
    const result = service ++ "receive-pack-result";
    var commands: std.ArrayList(Command) = .empty;
    var shallow = false;
    while (try in.next()) |raw| {
        if (mem.startsWith(u8, raw, "shallow ") and obj.valid(raw[8..])) {
            shallow = true;
            continue;
        }
        const line = raw[0 .. mem.findScalar(u8, raw, 0) orelse raw.len];
        if (line.len <= 82 or line.len > 1024 or line[40] != ' ' or line[81] != ' ' or !obj.valid(line[0..40]) or !obj.valid(line[41..81]) or mem.findAny(u8, line, "\r\n") != null) return error.invalid_request;
        if (commands.items.len >= fs.limits.pageRows) return error.push_too_large;
        try commands.append(r.a, .{ .old = line[0..40], .new = line[41..81], .ref = line[82..] });
    }
    if (commands.items.len == 0) return .{ .mime = result };
    try p.write(r, null);
    if (in.rest.len > 0) _ = try pack.ingest(r, p.project, in.rest);
    try w.line("unpack ok\n");
    for (commands.items) |cmd| {
        // One rejected command (e.g. a tag) must neither leave a partial
        // proof nor roll back another branch in this non-atomic Git push.
        try r.db.exec("SAVEPOINT command");
        apply(r, p, cmd, shallow) catch |err| {
            try r.db.exec("ROLLBACK TO command; RELEASE command");
            switch (err) {
                error.storage_unavailable, error.corrupt_object, error.busy, error.OutOfMemory => return err,
                else => {},
            }
            try w.print("ng {s} {s}\n", .{ cmd.ref, if (err == error.branches_only) @as(Str, "only branches can be pushed") else @errorName(err) });
            continue;
        };
        try r.db.exec("RELEASE command");
        try w.print("ok {s}\n", .{cmd.ref});
    }
    return w.end(result);
}

pub fn handle(r: *Req) !h.Response {
    const path = r.path;
    if (path.len < 5 or !mem.endsWith(u8, path[3], ".git")) return error.route_not_found;
    const p = try fs.open(r, path[2], path[3][0 .. path[3].len - 4]);
    var w: Packets = .{ .a = r.a };
    if (r.method == .GET and path.len == 6 and eq(path[4], "info") and eq(path[5], "refs")) return advertise(r, p, &w);
    if (r.method != .POST or path.len != 5) return error.route_not_found;
    const upload = eq(path[4], "git-upload-pack");
    const max: usize = if (upload) 4 << 20 else fs.limits.packBytes;
    if (r.body.len > max) return error.pack_too_large;
    var in: Input = .{ .rest = if (eq(r.header("content-encoding") orelse "", "gzip")) try pack.gunzip(r.a, r.body, max) else r.body };
    if (upload) return fetch(r, p, &w, &in);
    if (eq(path[4], "git-receive-pack")) return receive(r, p, &w, &in);
    return error.route_not_found;
}

test "packet line bounds and delimiter" {
    var input: Input = .{ .rest = "0008abc\n00010000PACK" };
    try std.testing.expectEqualStrings("abc", (try input.next()).?);
    try std.testing.expectEqualStrings("\x01", (try input.next()).?);
    try std.testing.expect(try input.next() == null);
    try std.testing.expectEqualStrings("PACK", input.rest);
    var bad: Input = .{ .rest = "ffffx" };
    try std.testing.expectError(error.invalid_request, bad.next());
}
