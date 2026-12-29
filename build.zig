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
    addGrove(b, target, optimize, bindings.createModule());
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

fn addGrove(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode, bindings: *std.Build.Module) void {
    const step = b.step("grove", "Build the Grove CLI and native library");
    const check = b.step("test-grove", "Run the Grove core tests");
    for ([_]bool{ false, true }) |lib| {
        const mod = b.createModule(.{
            .root_source_file = b.path(if (lib) "zig/grove_ffi.zig" else "zig/grove_main.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
            .pic = true,
        });
        mod.addImport("system", bindings);
        mod.linkSystemLibrary("sqlite3", .{});
        mod.linkSystemLibrary("z", .{});
        const artifact = if (lib) b.addLibrary(.{ .name = "grove", .linkage = .static, .root_module = mod }) else b.addExecutable(.{ .name = "grove", .root_module = mod });
        // A C caller need not bring a language runtime that supplies Zig's
        // wide-integer and floating point helpers.
        if (lib) artifact.bundle_compiler_rt = true;
        step.dependOn(&b.addInstallArtifact(artifact, .{}).step);
        if (!lib) check.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = mod })).step);
        if (!lib) {
            inline for (.{ "diff", "state" }) |name| {
                const fuzz = b.addRunArtifact(b.addTest(.{ .root_module = mod, .filters = &.{"fuzz " ++ name} }));
                b.step("fuzz-grove-" ++ name, "Fuzz Grove " ++ name ++ " with an independent oracle").dependOn(&fuzz.step);
            }
            const units = b.addRunArtifact(b.addTest(.{ .root_module = mod, .filters = &.{"unit:"} }));
            b.step("unit-grove", "Exercise isolated Grove contracts without external processes").dependOn(&units.step);
            const costs = b.addRunArtifact(b.addTest(.{ .root_module = mod, .filters = &.{"work budget:"} }));
            costs.stdio = .inherit; // Print work counters directly from the standalone runner.
            costs.setEnvironmentVariable("GROVE_BENCH_LOG", "1");
            b.step("bench-grove", "Check deterministic Grove work budgets").dependOn(&costs.step);
        }
    }
}
