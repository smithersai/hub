const std = @import("std");
const h = @import("common.zig");
const Str = h.Str;

pub fn name(s: Str) bool {
    if (s.len == 0 or s.len > 128) return false;
    for (s) |ch| if (!std.ascii.isAlphanumeric(ch) and std.mem.findScalar(u8, "._@:-", ch) == null) return false;
    return true;
}

fn decode(a: h.Allocator, s: Str, codecs: std.base64.Codecs) !Str {
    const bytes = try a.alloc(u8, try codecs.Decoder.calcSizeForSlice(s));
    try codecs.Decoder.decode(bytes, s);
    return bytes;
}

fn verify(r: *h.Request, secret: Str, auth: Str) !void {
    if (secret.len < 16) return error.unauthenticated;
    const token = if (std.mem.startsWith(u8, auth, "Bearer "))
        auth[7..]
    else if (h.eq(r.path[1], "git") and std.mem.startsWith(u8, auth, "Basic ")) blk: {
        const cred = try decode(r.a, auth[6..], std.base64.standard);
        const colon = std.mem.findScalar(u8, cred, ':') orelse return error.unauthenticated;
        break :blk cred[colon + 1 ..];
    } else return error.unauthenticated;

    var it = std.mem.splitScalar(u8, token, '.');
    if (!h.eq(it.next().?, "sh1")) return error.unauthenticated;
    const payload = it.next() orelse return error.unauthenticated;
    const sig = it.next() orelse return error.unauthenticated;
    if (it.next() != null or sig.len != 43) return error.unauthenticated;
    var mac: [32]u8 = undefined;
    std.crypto.auth.hmac.sha2.HmacSha256.create(&mac, payload, secret);
    var formatted: [43]u8 = undefined;
    _ = std.base64.url_safe_no_pad.Encoder.encode(&formatted, &mac);
    if (!std.crypto.timing_safe.eql([43]u8, formatted, sig[0..43].*)) return error.unauthenticated;
    const raw = try decode(r.a, payload, std.base64.url_safe_no_pad);
    const claims = try std.json.parseFromSliceLeaky(h.Value, r.a, raw, .{});
    if (claims != .object) return error.unauthenticated;
    const actor = claims.object.get("actor") orelse return error.unauthenticated;
    const iat = try timestamp(claims.object.get("iatMs") orelse return error.unauthenticated);
    const exp = try timestamp(claims.object.get("expMs") orelse return error.unauthenticated);
    if (actor != .string or !name(actor.string) or iat > exp or exp < @as(f64, @floatFromInt(r.now))) return error.unauthenticated;
    if (claims.object.get("repos")) |scope| {
        if (scope != .array) return error.unauthenticated;
        const repos = try r.a.alloc(Str, scope.array.items.len);
        for (scope.array.items, repos) |v, *s| {
            if (v != .string or v.string.len == 0) return error.unauthenticated;
            s.* = v.string;
        }
        r.repos = repos;
    }
    r.actor = actor.string;
}

fn timestamp(v: h.Value) !f64 {
    return switch (v) {
        .integer => @floatFromInt(v.integer),
        .float => v.float,
        else => error.unauthenticated,
    };
}

pub fn authenticate(r: *h.Request, secret: ?Str, unsigned: bool) !void {
    if (secret) |key| {
        verify(r, key, r.header("authorization") orelse return error.unauthenticated) catch return error.unauthenticated;
        return;
    }
    const actor = r.header("x-smithers-actor") orelse return error.unauthenticated;
    if (!unsigned or !name(actor)) return error.unauthenticated;
    r.actor = actor;
}

test "secret always disables unsigned headers" {
    var req: h.Request = .{ .db = undefined, .a = std.testing.allocator, .now = 0, .method = .GET, .headers = &.{.{ .name = "X-Smithers-Actor", .value = "ada" }} };
    try std.testing.expectError(error.unauthenticated, authenticate(&req, "0123456789012345", true));
    try std.testing.expectError(error.unauthenticated, authenticate(&req, null, false));
    try authenticate(&req, null, true);
    try std.testing.expectEqualStrings("ada", req.actor);
}
