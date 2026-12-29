const std = @import("std");
const t = std.testing;
const h = @import("common.zig");
const m = @import("snapshot_manifest.zig");
const s = @import("snapshot.zig");
const S = h.Str;
const R = h.Request;
const fmt = std.fmt.allocPrint;
const repo = "org/docs";
const commits = "/v1/repos/org/docs/commits";
const stacks = "/v1/repos/org/docs/stacks";
const owner = "alice";
const writer = "bob";

fn fixture(a: std.mem.Allocator) !R {
    const db = try h.Db.open(a, ":memory:");
    errdefer db.deinit();
    try db.exec(@embedFile("schema.sql"));
    try db.exec(s.schema);
    try db.exec("BEGIN IMMEDIATE");
    var r: R = .{ .a = a, .db = db, .actor = owner, .method = .GET, .now = 123456 };
    try s.create(&r, repo);
    try s.grantRole(&r, repo, writer, "contributor");
    try s.create(&r, "org/other");
    try db.exec("COMMIT");
    return r;
}

fn request(r: *R, method: std.http.Method, path: S, payload: S, status: u16) !h.Response {
    try r.target(path);
    r.method = method;
    r.body = payload;
    try r.db.exec("BEGIN IMMEDIATE");
    errdefer r.db.exec("ROLLBACK") catch @panic("test rollback failed");
    const res = try s.handle(r);
    if (res.status != status) std.debug.print("{t} {s} got {s}\n", .{ method, path, res.body });
    try t.expectEqual(status, res.status);
    try r.db.exec(if (res.status >= 400) "ROLLBACK" else "COMMIT");
    return res;
}

fn post(r: *R, path: S, payload: S, status: u16) !S {
    return (try request(r, .POST, path, payload, status)).body;
}

fn field(r: *R, raw: S, key: S) !S {
    const body = try std.json.parseFromSliceLeaky(h.Value, r.a, raw, .{});
    return body.object.get(key).?.string;
}

fn blob(r: *R, bytes: S) !S {
    return field(r, (try request(r, .PUT, "/v1/blobs/auto", bytes, 201)).body, "sha256");
}

fn contains(raw: S, part: S) !void {
    if (std.mem.find(u8, raw, part) == null) {
        std.debug.print("missing {s} in {s}\n", .{ part, raw });
        return error.TestExpectedEqual;
    }
}

test "scoped blobs need live ACLs and failed publications grant no access" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    const hash = try blob(&r, "secret");
    const path = try fmt(a, "/v1/blobs/{s}", .{hash});
    const delta = try fmt(a,
        \\{{"message":"save","targetRef":"main","delta":[{{"op":"put","path":"dir/x","sha256":"{s}","size":17}}]}}
    , .{hash});
    r.actor = writer;
    _ = try request(&r, .GET, path, "", 403);
    _ = try post(&r, commits, delta, 403);
    _ = try post(&r, commits,
        \\{"message":"","targetRef":"refs/heads/main","delta":[]}
    , 403);
    _ = try post(&r, commits,
        \\{"message":"","targetRef":"stacks/alice/work","delta":[]}
    , 403);
    _ = try post(&r, commits, try fmt(a,
        \\{{"message":"failed","targetRef":"topic","delta":[{{"op":"put","path":"x","sha256":"{s}"}}]}}
    , .{hash}), 403);
    try t.expect(!try r.db.exists("SELECT 1 FROM snap_refs WHERE name='topic'", .{}));
    r.actor = owner;
    const before = (try request(&r, .GET, "/v1/repos/org/docs/refs/main", "", 200)).body;
    const c = try post(&r, commits, delta, 201);
    const id = try field(&r, c, "commitId");
    _ = try post(&r, commits, try fmt(a,
        \\{{"message":"stale","targetRef":"main","expectedHeadCommitId":"{s}","delta":[]}}
    , .{try field(&r, before, "commitId")}), 409);
    const tree = (try request(&r, .GET, try fmt(a, commits ++ "/{s}/tree.json", .{id}), "", 200)).body;
    try contains(tree, "\"kind\":\"file\"");
    try contains(tree, "\"size\":6");
    const bytes = try request(&r, .GET, try fmt(a, commits ++ "/{s}/tree.sfs1", .{id}), "", 200);
    try t.expectEqualStrings(try field(&r, c, "manifestSha256"), try m.sha(a, bytes.body));
    r.repos = &.{"org/other"};
    _ = try request(&r, .GET, path, "", 403);
    _ = try request(&r, .GET, "/v1/repos/org/docs/refs/main", "", 401);
    r.repos = null;
    r.actor = writer;
    const batch = try post(&r, "/v1/blobs/batch", try fmt(a, "{{\"sha256s\":[\"{s}\"]}}", .{hash}), 200);
    try t.expectEqualStrings("BCH1\x01\x00\x00\x00", batch[0..8]);
    try t.expectEqualStrings(hash, batch[8..72]);
    try t.expectEqualStrings("secret", batch[76..]);
    r.actor = owner;
    try s.revokeRole(&r, repo, writer);
    try t.expectError(error.invalid_request, s.revokeRole(&r, repo, owner));
    r.actor = writer;
    _ = try request(&r, .GET, path, "", 403);
    _ = try request(&r, .GET, "/v1/repos/org/docs/refs/main", "", 403);
    r.actor = owner;
    try r.db.run("UPDATE snap_objects SET data=x'00' WHERE sha=?", .{hash});
    _ = try request(&r, .GET, path, "", 500);
    try t.expectEqualStrings(hash, try blob(&r, "secret"));
    _ = try request(&r, .GET, path, "", 200);
}

test "overlay generation, forked writable ref and live overlay grant" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    r.actor = writer;
    r.repos = &.{repo};
    const hash = try blob(&r, "abc");
    const path = try fmt(a, "/v1/blobs/{s}", .{hash});
    _ = try request(&r, .GET, path, "", 200);
    const created = try post(&r, "/v1/sandboxes",
        \\{"sandboxId":"draft","mounts":[{"repoId":"org/docs"}]}
    , 201);
    try contains(created, "\"writable\":false");
    const change = try fmt(a,
        \\{{"expectedGeneration":1,"overlay":[{{"repoId":"org/docs","op":"put","path":"/bin/","size":24,"sha256":"{s}"}}]}}
    , .{hash});
    const overlay = "/v1/sandboxes/draft/overlay";
    _ = try request(&r, .PUT, overlay,
        \\{"expectedGeneration":1,"overlay":[{"repoId":"org/docs","op":"mkdir","path":"x","mode":4294967296}]}
    , 400);
    const saved = try request(&r, .PUT, overlay, change, 200);
    try contains(saved.body, "\"generation\":2");
    try contains(saved.body, "\"size\":3");
    try contains(saved.body, "\"path\":\"bin\"");
    _ = try request(&r, .PUT, overlay, change, 409);
    r.repos = &.{"org/other"};
    _ = try request(&r, .GET, path, "", 403);
    _ = try request(&r, .PUT, overlay, "{\"overlay\":[],\"mounts\":[]}", 403);
    r.repos = &.{repo};
    const fork = try post(&r, "/v1/sandboxes/draft/fork", "{\"newSandboxId\":\"copy\"}", 201);
    try contains(fork, "\"ref\":\"stacks/bob/copy\"");
    try contains(fork, "\"writable\":true");
    try t.expectEqualStrings(saved.body, (try request(&r, .GET, "/v1/sandboxes/draft", "", 200)).body);
    _ = try request(&r, .PUT, overlay, "{\"overlay\":[]}", 200);
    _ = try request(&r, .GET, path, "", 200);
    _ = try request(&r, .PUT, "/v1/sandboxes/copy/overlay", "{\"overlay\":[]}", 200);
    _ = try request(&r, .GET, path, "", 403);
}

test "nested stack publication, stale landing and rebase" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    r.actor = writer;
    const parent = try post(&r, stacks, "", 201);
    const ref = try field(&r, parent, "headRef");
    const base = try fmt(a, "{{\"baseRef\":\"{s}\"}}", .{ref});
    const child = try post(&r, stacks, base, 201);
    const child_land = try fmt(a, stacks ++ "/{s}/land", .{try field(&r, child, "stackId")});
    const parent_id = try field(&r, parent, "stackId");
    const parent_land = try fmt(a, stacks ++ "/{s}/land", .{parent_id});
    _ = try post(&r, commits, try fmt(a,
        \\{{"targetRef":"{s}","message":"draft","delta":[{{"op":"mkdir","path":"draft"}}]}}
    , .{try field(&r, child, "headRef")}), 201);
    _ = try post(&r, child_land, "", 403);
    r.actor = owner;
    const published = try post(&r, child_land, "", 200);
    _ = try post(&r, child_land, "", 409);
    try contains((try r.db.one("SELECT record FROM snap_stacks WHERE id=?", .{parent_id})).?, try field(&r, published, "commitId"));
    _ = try post(&r, commits,
        \\{"targetRef":"main","message":"upstream","delta":[{"op":"mkdir","path":"release"}]}
    , 201);
    _ = try post(&r, parent_land, "", 409);
    _ = try post(&r, try fmt(a, stacks ++ "/{s}/rebase", .{parent_id}), "", 200);
    const pending = try post(&r, stacks, base, 201);
    const landed = try post(&r, parent_land, "", 200);
    const entries = (try request(&r, .GET, try fmt(a, commits ++ "/{s}/tree.json", .{try field(&r, landed, "commitId")}), "", 200)).body;
    try contains(entries, "draft");
    try contains(entries, "release");
    const tip = try r.db.one("SELECT head FROM snap_refs WHERE name=?", .{ref});
    _ = try post(&r, try fmt(a, stacks ++ "/{s}/land", .{try field(&r, pending, "stackId")}), "", 409);
    try t.expectEqualStrings(tip.?, (try r.db.one("SELECT head FROM snap_refs WHERE name=?", .{ref})).?);
}

test "package pins and platform aliases share one verified publication" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    const hash = try blob(&r, "file");
    const input = &[_]m.Entry{.{ .path = "path/to/file", .kind = .file, .mode = 0o100644, .sha256 = hash }};
    try r.db.exec("BEGIN IMMEDIATE");
    const store = try s.registerPackageStore(&r, "pnpm", "pin", "os-name", "x64", "lock", input);
    try r.db.exec("COMMIT");
    try t.expectEqual(3, store.entryCount);
    try t.expectError(error.conflict, s.registerPackageStore(&r, "pnpm", "os-name-x64", "other", "amd", "lock", input));
    r.actor = "";
    const pinned = try request(&r, .GET, "/v1/stores/pnpm/pin/tree.sfs1", "", 200);
    const alias = try request(&r, .GET, "/v1/stores/pnpm/os-name-x64/tree.sfs1", "", 200);
    try t.expectEqualStrings("public, no-cache", alias.cache);
    try t.expectEqualStrings("public, max-age=31536000, immutable", pinned.cache);
    try t.expectEqualStrings(alias.etag.?, pinned.etag.?);
    try t.expectEqualStrings(alias.body, pinned.body);
    r.actor = "other";
    _ = try request(&r, .GET, try fmt(a, "/v1/blobs/{s}", .{hash}), "", 200);
}

const Peer = struct {
    c: m.Commit,
    manifest: S,
    bytes: ?S,
    pub fn resolveRef(self: *const Peer, _: h.Allocator, project: S, ref: S) !@import("snapshot_peer.zig").Resolution {
        return .{ .repoId = project, .ref = ref, .role = "maintainer", .defaultBranch = "release/stable", .commitId = self.c.commitId };
    }
    pub fn getCommit(self: *const Peer, _: h.Allocator, _: S, _: S) !m.Commit {
        return self.c;
    }
    pub fn getTreeSfs1(self: *const Peer, _: h.Allocator, _: S, _: S) !S {
        return self.manifest;
    }
    pub fn getBlob(self: *const Peer, _: h.Allocator, _: S) !S {
        return self.bytes orelse error.forbidden;
    }
};

test "peer import requires proof of private content, correct sizes, ACL and CAS" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    try t.expectError(error.invalid_request, s.syncHttp(&r, t.io, "http://127.0.0.1", "bad", "main", null, null));
    const hash = try blob(&r, "private");
    r.actor = writer;
    const project = "mirror/docs";
    const ref = "release/stable";
    var entry: m.Entry = .{ .path = "file", .kind = .file, .sha256 = hash, .mode = 0o100644, .size = 7 };
    const manifest = try m.encode(a, &.{entry});
    var peer: Peer = .{ .c = try m.commit(a, project, try m.sha(a, manifest), "tree", null, writer, 123, "import"), .manifest = manifest, .bytes = null };
    try t.expectError(error.forbidden, s.syncFromPeer(&r, &peer, project, ref, .{}));
    peer.bytes = "changed";
    try t.expectError(error.corrupt_object, s.syncFromPeer(&r, &peer, project, ref, .{}));
    peer.bytes = "private";
    entry.size = 9;
    var liar = peer;
    liar.manifest = try m.encode(a, &.{entry});
    liar.c.manifestSha256 = try m.sha(a, liar.manifest);
    try t.expectError(error.corrupt_object, s.syncFromPeer(&r, &liar, project, ref, .{}));
    try t.expect(!try r.db.exists("SELECT 1 FROM snap_repos WHERE id=?", .{project}));
    const first = try s.syncFromPeer(&r, &peer, project, ref, .{});
    const info = (try request(&r, .GET, "/v1/repos/mirror/docs/refs/release/stable", "", 200)).body;
    try contains(info, "\"defaultBranch\":\"release/stable\"");
    try t.expectEqualStrings(first.commitId, try field(&r, info, "commitId"));
    peer.bytes = null;
    _ = try s.syncFromPeer(&r, &peer, project, ref, .{ .expectedHeadCommitId = first.commitId });
    try t.expectError(error.conflict, s.syncFromPeer(&r, &peer, project, ref, .{ .expectedHeadCommitId = "stale" }));
    try s.grantRole(&r, project, owner, "contributor");
    r.actor = owner;
    try t.expectError(error.forbidden, s.syncFromPeer(&r, &peer, project, ref, .{}));
    r.actor = "outsider";
    _ = try request(&r, .GET, "/v1/repos/mirror/docs/refs/release/stable", "", 403);
}

test "a shared fork retains a dropped draft only while its viewer can read the project" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    try s.grantRole(&r, repo, writer, "viewer");
    const hash = try blob(&r, "draft");
    const path = try fmt(a, "/v1/blobs/{s}", .{hash});
    r.body =
        \\{"sandboxId":"box","mounts":[{"repoId":"org/docs"}]}
    ;
    try r.db.exec("BEGIN IMMEDIATE");
    _ = try s.createSandbox(&r, &.{writer});
    try r.db.exec("COMMIT");
    _ = try request(&r, .PUT, "/v1/sandboxes/box/overlay", try fmt(a,
        \\{{"overlay":[{{"repoId":"org/docs","op":"put","path":"draft","sha256":"{s}"}}]}}
    , .{hash}), 200);
    r.actor = writer;
    _ = try post(&r, "/v1/sandboxes/box/fork", "{\"newSandboxId\":\"shared\"}", 201);
    r.actor = owner;
    _ = try request(&r, .GET, "/v1/sandboxes/shared", "", 403);
    _ = try request(&r, .PUT, "/v1/sandboxes/box/overlay", "{\"overlay\":[]}", 200);
    r.actor = writer;
    _ = try request(&r, .GET, path, "", 200);
    r.actor = owner;
    try s.revokeRole(&r, repo, writer);
    r.actor = writer;
    _ = try request(&r, .GET, path, "", 403);
    _ = try request(&r, .GET, "/v1/sandboxes/shared", "", 403);
}

test "conflicted rebases name only divergent paths and preserve the stack head" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var r = try fixture(a);
    defer r.db.deinit();
    _ = try post(&r, commits,
        \\{"targetRef":"main","message":"base","delta":[{"op":"symlink","path":"current","target":"v0"}]}
    , 201);
    const stack = try post(&r, stacks, "", 201);
    const ref = try field(&r, stack, "headRef");
    const change = try post(&r, commits, try fmt(a,
        \\{{"targetRef":"{s}","message":"ours","delta":[{{"op":"symlink","path":"current","target":"v1"}},{{"op":"mkdir","path":"other"}}]}}
    , .{ref}), 201);
    _ = try post(&r, commits,
        \\{"targetRef":"main","message":"theirs","delta":[{"op":"symlink","path":"current","target":"v2"}]}
    , 201);
    const problem = try post(&r, try fmt(a, stacks ++ "/{s}/rebase", .{try field(&r, stack, "stackId")}), "", 409);
    try contains(problem, "current(modify-modify)");
    try t.expect(std.mem.find(u8, problem, "other") == null);
    try t.expectEqualStrings(try field(&r, change, "commitId"), (try r.db.one("SELECT head FROM snap_refs WHERE name=?", .{ref})).?);
}
