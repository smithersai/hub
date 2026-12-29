//! PACK v2. A transaction publishes all objects or none. Thin delta bases
//! are resolved through the requesting project's grants, never by account.
const std = @import("std");
const c = @import("system");
const h = @import("common.zig");
const obj = @import("objects.zig");
const fs = @import("fs.zig");
const limits = fs.limits;
const Str = h.Str;
const Allocator = h.Allocator;
const Object = obj.Object;
const Sha1 = std.crypto.hash.Sha1;

const Cursor = struct {
    bytes: Str,
    pos: usize = 0,
    fn take(cur: *Cursor, n: usize) !Str {
        if (n > cur.bytes.len - cur.pos) return error.invalid_pack;
        defer cur.pos += n;
        return cur.bytes[cur.pos..][0..n];
    }
    fn byte(cur: *Cursor) !u8 {
        return (try cur.take(1))[0];
    }
    fn variable(cur: *Cursor, first: u8, bits: u6) !usize {
        var val: usize = first & @as(u8, if (bits == 4) 15 else 127);
        var shift = bits;
        var b = first;
        while (b & 128 != 0) {
            if (shift >= 32) return error.invalid_pack;
            b = try cur.byte();
            val |= @as(usize, b & 127) << shift;
            shift += 7;
        }
        return val;
    }
    fn offset(cur: *Cursor) !usize {
        var b = try cur.byte();
        var distance: usize = b & 127;
        while (b & 128 != 0) {
            if (distance > limits.packBytes) return error.invalid_pack;
            b = try cur.byte();
            distance = (distance + 1) * 128 + (b & 127);
        }
        return distance;
    }
};

pub fn inflate(a: Allocator, data: Str, expected: usize, consumed: *usize) !Str {
    const out = try a.alloc(u8, expected + 1);
    var len: c_ulong = out.len;
    var src_len: c_ulong = data.len;
    const result = c.uncompress2(out.ptr, &len, data.ptr, &src_len);
    if (result != c.Z_OK or len != expected) return error.invalid_pack;
    consumed.* = src_len;
    return out[0..len];
}

pub fn gunzip(a: Allocator, data: Str, max: usize) !Str {
    var z = std.mem.zeroes(c.z_stream);
    if (c.inflateInit2_(&z, 31, c.ZLIB_VERSION, @sizeOf(c.z_stream)) != c.Z_OK) return error.invalid_request;
    defer _ = c.inflateEnd(&z);
    const out = try a.alloc(u8, max + 1);
    z.next_in = @constCast(data.ptr);
    z.avail_in = @intCast(data.len);
    z.next_out = out.ptr;
    z.avail_out = @intCast(out.len);
    if (c.inflate(&z, c.Z_FINISH) != c.Z_STREAM_END or z.avail_in != 0 or z.total_out > max) return error.invalid_request;
    return out[0..z.total_out];
}

fn sizeLimit(kind: obj.Kind) usize {
    return switch (kind) {
        .blob => limits.objectBytes,
        .tree => limits.treeBytes,
        .commit, .tag => limits.commitBytes,
    };
}

fn applyDelta(a: Allocator, base: Object, data: Str, budget: *usize) !Object {
    var cur: Cursor = .{ .bytes = data };
    if (try cur.variable(try cur.byte(), 7) != base.data.len) return error.invalid_pack;
    const n = try cur.variable(try cur.byte(), 7);
    if (n > sizeLimit(base.kind)) return error.object_too_large;
    if (n > budget.*) return error.pack_too_large;
    budget.* -= n;
    const out = try a.alloc(u8, n);
    var pos: usize = 0;
    while (cur.pos < data.len) {
        const op = try cur.byte();
        if (op == 0) return error.invalid_pack;
        var bytes: Str = undefined;
        if (op & 128 != 0) {
            var start: usize = 0;
            var count: usize = 0;
            inline for (0..4) |i| if (op & (1 << i) != 0) {
                start |= @as(usize, try cur.byte()) << (8 * i);
            };
            inline for (0..3) |i| if (op & (16 << i) != 0) {
                count |= @as(usize, try cur.byte()) << (8 * i);
            };
            if (count == 0) count = 65536;
            if (start + count > base.data.len) return error.invalid_pack;
            bytes = base.data[start..][0..count];
        } else bytes = try cur.take(op);
        if (bytes.len > n - pos) return error.invalid_pack;
        @memcpy(out[pos..][0..bytes.len], bytes);
        pos += bytes.len;
    }
    if (pos != n) return error.invalid_pack;
    return Object.make(a, base.kind, out);
}

const Entry = struct {
    resolved: ?Object = null,
    ref: ?Str = null,
    ofs: ?usize = null,
    data: Str,
};

pub fn ingest(r: *h.Request, project: Str, bytes: Str) !usize {
    if (bytes.len > limits.packBytes) return error.pack_too_large;
    if (bytes.len < 32 or !h.eq(bytes[0..4], "PACK") or std.mem.readInt(u32, bytes[4..8], .big) != 2) return error.invalid_pack;
    const count = std.mem.readInt(u32, bytes[8..12], .big);
    if (count > limits.packObjects) return error.pack_too_large;
    var cur = Cursor{ .bytes = bytes[0 .. bytes.len - 20], .pos = 12 };
    var checksum: [20]u8 = undefined;
    Sha1.hash(cur.bytes, &checksum, .{});
    if (!h.eq(&checksum, bytes[cur.bytes.len..])) return error.invalid_pack;

    var arena = std.heap.ArenaAllocator.init(std.heap.c_allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const entries = try a.alloc(Entry, count);
    var offsets = std.AutoHashMap(usize, usize).init(a);
    var known = std.StringHashMap(Object).init(a);
    var total: usize = 0;
    var pending: usize = 0;
    for (entries, 0..) |*entry, i| {
        const start = cur.pos;
        const first = try cur.byte();
        const kind = (first >> 4) & 7;
        const size = try cur.variable(first, 4);
        if (kind == 0 or kind == 5) return error.invalid_pack;
        entry.* = .{ .data = "" };
        if (kind == 6) {
            const back = try cur.offset();
            if (back > start) return error.invalid_pack;
            entry.ofs = offsets.get(start - back) orelse return error.invalid_pack;
        } else if (kind == 7) entry.ref = try obj.hex(a, try cur.take(20));
        if (kind > 4) pending += 1;
        if (size > limits.objectBytes or (kind <= 4 and size > sizeLimit(@fromBackingInt(@as(u4, @intCast(kind)))))) return error.object_too_large;
        total += size;
        if (total > limits.packInflatedBytes or (pending > 0 and total > limits.deltaPackInflatedBytes)) return error.pack_too_large;
        var consumed: usize = 0;
        entry.data = try inflate(a, cur.bytes[cur.pos..], size, &consumed);
        cur.pos += consumed;
        try offsets.put(start, i);
        if (kind <= 4) {
            const o = try Object.make(a, @fromBackingInt(@as(u4, @intCast(kind))), entry.data);
            entry.resolved = o;
            try known.put(o.oid, o);
        }
    }
    if (cur.pos != cur.bytes.len) return error.invalid_pack;
    var budget: usize = limits.deltaPackInflatedBytes -| total;
    var attempted = std.StringHashMap(void).init(a);
    var passes: usize = 0;
    while (pending != 0) {
        const before = pending;
        passes += 1;
        if (passes > 128) return error.invalid_pack;
        for (entries) |*entry| {
            if (entry.resolved != null) continue;
            const base = if (entry.ofs) |i| entries[i].resolved orelse continue else blk: {
                const oid = entry.ref.?;
                if (known.get(oid)) |o| break :blk o;
                if ((try attempted.getOrPut(oid)).found_existing) continue;
                const o = Object.load(a, r.db, project, oid, budget) catch |err| switch (err) {
                    error.object_not_found => continue,
                    else => return err,
                };
                budget -= o.data.len;
                try known.put(oid, o);
                break :blk o;
            };
            const o = try applyDelta(a, base, entry.data, &budget);
            try known.put(o.oid, o);
            entry.resolved = o;
            pending -= 1;
        }
        if (before == pending) return error.invalid_pack;
    }
    for (entries) |entry| {
        var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
        defer scratch.deinit();
        try entry.resolved.?.validate(scratch.allocator(), r);
    }
    for (entries) |entry| try entry.resolved.?.store(r, project);
    return count;
}

pub const Output = struct {
    bytes: std.ArrayList(u8) = .empty,
    a: Allocator,
    count: u32 = 0,

    pub fn append(out: *Output, o: Object) !void {
        const a = out.a;
        if (out.count == 0) try out.bytes.appendSlice(a, "PACK\x00\x00\x00\x02\x00\x00\x00\x00");
        const bound = c.compressBound(o.data.len);
        if (out.bytes.items.len + bound > limits.packInflatedBytes) return error.pack_too_large;
        var n = o.data.len;
        var b: u8 = (@as(u8, @backingInt(o.kind)) << 4) | @as(u8, @truncate(n & 15));
        n >>= 4;
        while (n != 0) {
            try out.bytes.append(a, b | 128);
            b = @truncate(n & 127);
            n >>= 7;
        }
        try out.bytes.append(a, b);
        var len: c_ulong = bound;
        try out.bytes.ensureUnusedCapacity(a, bound);
        if (c.compress2(out.bytes.unusedCapacitySlice().ptr, &len, o.data.ptr, o.data.len, 1) != c.Z_OK) return error.storage_unavailable;
        out.bytes.items.len += len;
        out.count += 1;
    }

    pub fn finish(out: *Output) !Str {
        if (out.count == 0) try out.bytes.appendSlice(out.a, "PACK\x00\x00\x00\x02\x00\x00\x00\x00");
        std.mem.writeInt(u32, out.bytes.items[8..12], out.count, .big);
        var checksum: [20]u8 = undefined;
        Sha1.hash(out.bytes.items, &checksum, .{});
        try out.bytes.appendSlice(out.a, &checksum);
        return out.bytes.items;
    }
};

test "delta copy, insert and declared lengths are bounded" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const base = try Object.make(a, .blob, "abc");
    var budget: usize = 4;
    const o = try applyDelta(a, base, "\x03\x04\x90\x03\x01d", &budget);
    try std.testing.expectEqualStrings("abcd", o.data);
    try std.testing.expectError(error.pack_too_large, applyDelta(a, base, "\x03\x04", &budget));
    budget = 10;
    try std.testing.expectError(error.invalid_pack, applyDelta(a, base, "\x03\x04\x90\x04", &budget));
}
