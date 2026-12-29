//! Returned strings are NUL terminated and owned by the caller until grove_free.
const std = @import("std");
const core = @import("grove.zig");
const c = @import("system");

export fn grove_dispatch(raw: ?[*:0]const u8) ?[*:0]u8 {
    const a = std.heap.c_allocator;
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    var threaded = std.Io.Threaded.init(a, .{ .environ = .{ .block = .{ .slice = std.mem.span(std.c.environ) } } });
    defer threaded.deinit();
    const value = core.dispatch(arena.allocator(), threaded.io(), std.mem.span(raw orelse return null), null, null) catch |err| core.failure(arena.allocator(), err) catch return null;
    return (a.dupeSentinel(u8, value, 0) catch return null).ptr;
}
export fn grove_free(ptr: ?[*:0]u8) void {
    if (ptr) |p| std.heap.c_allocator.free(std.mem.span(p));
}
