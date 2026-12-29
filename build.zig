const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const bindings = b.addTranslateC(.{
        .root_source_file = b.path("zig/system.h"),
        .target = target,
        .optimize = optimize,
    });
    const mod = b.createModule(.{
        .root_source_file = b.path("zig/main.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    mod.addImport("system", bindings.createModule());
    mod.linkSystemLibrary("sqlite3", .{});
    mod.linkSystemLibrary("z", .{});

    const exe = b.addExecutable(.{ .name = "smithers-hub", .root_module = mod });
    b.installArtifact(exe);
    const run = b.addRunArtifact(exe);
    run.addPassthruArgs();
    b.step("run", "Run the native Hub daemon").dependOn(&run.step);
    const tests = b.addTest(.{ .root_module = mod });
    b.step("test", "Run native tests").dependOn(&b.addRunArtifact(tests).step);
}
