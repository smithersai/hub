//! Snapshot Hub. The server wraps each call in BEGIN IMMEDIATE through
//! response construction. An error or a non-success status rolls back all
//! changes, including attached scopes, ref moves and nested stack updates.
const std = @import("std");
const h = @import("common.zig");
const m = @import("snapshot_manifest.zig");
const S = h.Str;
const R = h.Request;
const V = h.Value;
const eq = h.eq;
const fmt = std.fmt.allocPrint;
const mem = std.mem;

pub const schema: S =
    \\CREATE TABLE IF NOT EXISTS snap_repos(id TEXT PRIMARY KEY,default_branch TEXT NOT NULL,visibility TEXT NOT NULL,created_at INTEGER NOT NULL);
    \\CREATE TABLE IF NOT EXISTS snap_acl(repo TEXT,actor TEXT,role TEXT NOT NULL,PRIMARY KEY(repo,actor));
    \\CREATE TABLE IF NOT EXISTS snap_refs(repo TEXT,name TEXT,head TEXT NOT NULL,PRIMARY KEY(repo,name));
    \\CREATE TABLE IF NOT EXISTS snap_commits(repo TEXT,id TEXT,record TEXT NOT NULL,PRIMARY KEY(repo,id));
    \\CREATE TABLE IF NOT EXISTS snap_objects(sha TEXT PRIMARY KEY,data BLOB NOT NULL);
    \\CREATE TABLE IF NOT EXISTS snap_scopes(sha TEXT,kind TEXT,value TEXT,PRIMARY KEY(sha,kind,value));
    \\CREATE TABLE IF NOT EXISTS snap_sandboxes(id TEXT PRIMARY KEY,record TEXT NOT NULL);
    \\CREATE TABLE IF NOT EXISTS snap_access(sandbox TEXT,actor TEXT,PRIMARY KEY(sandbox,actor));
    \\CREATE TABLE IF NOT EXISTS snap_overlay(sha TEXT,sandbox TEXT,repo TEXT,PRIMARY KEY(sha,sandbox,repo));
    \\CREATE INDEX IF NOT EXISTS snap_overlay_by_box ON snap_overlay(sandbox);
    \\CREATE TABLE IF NOT EXISTS snap_stacks(repo TEXT,id TEXT,head_ref TEXT,record TEXT NOT NULL,PRIMARY KEY(repo,id),UNIQUE(repo,head_ref));
    \\CREATE TABLE IF NOT EXISTS snap_stores(manager TEXT,name TEXT,record TEXT NOT NULL,PRIMARY KEY(manager,name));
;

fn stringify(r: *R, value: anytype) !S {
    return std.json.Stringify.valueAlloc(r.a, value, .{ .emit_null_optional_fields = false });
}

fn json(r: *R, status: u16, value: anytype) !h.Response {
    return .{ .status = status, .body = try stringify(r, value) };
}

fn record(r: *R, comptime T: type, bytes: ?S) !T {
    const data = bytes orelse return error.not_found;
    return std.json.parseFromSliceLeaky(T, r.a, data, .{}) catch return error.corrupt_object;
}

fn body(r: *R, optional: bool) !V {
    if (optional and r.body.len == 0) return .{ .object = .empty };
    const v = try r.parse();
    if (v != .object) return error.invalid_request;
    return v;
}

fn optionalString(v: V, key: S) !?S {
    if (v != .object) return error.invalid_request;
    const x = v.object.get(key) orelse return null;
    if (x != .string) return error.invalid_request;
    return x.string;
}

fn string(v: V, key: S) !S {
    return (try optionalString(v, key)) orelse return error.invalid_request;
}

fn array(v: V, key: S) ![]const V {
    if (v != .object) return error.invalid_request;
    const x = v.object.get(key) orelse return error.invalid_request;
    if (x != .array) return error.invalid_request;
    return x.array.items;
}

fn natural(v: V, key: S, max: u64) !?u64 {
    if (v != .object) return error.invalid_request;
    const x = v.object.get(key) orelse return null;
    if (x != .integer or x.integer < 0 or x.integer > max) return error.invalid_request;
    return @intCast(x.integer);
}

fn changes(r: *R, raw: []const V, overlay: bool) ![]m.Change {
    if (raw.len > 1_000_000) return error.invalid_request;
    const result = try r.a.alloc(m.Change, raw.len);
    for (result, raw) |*c, v| {
        const op = try string(v, "op");
        const mode = try natural(v, "mode", 0xffff_ffff);
        _ = try natural(v, "size", 9007199254740991);
        c.* = .{
            .path = try m.path(try string(v, "path")),
            .op = if (eq(op, "put")) .put else if (eq(op, "mkdir")) .mkdir else if (eq(op, "symlink")) .symlink else if (eq(op, "tombstone")) .tombstone else return error.invalid_request,
            .repoId = if (overlay) try string(v, "repoId") else null,
            .mode = if (mode) |n| @intCast(n) else null,
        };
        switch (c.op) {
            .put => {
                c.kind = "file";
                c.sha256 = try m.cleanSha(r.a, try string(v, "sha256"));
            },
            .symlink => {
                c.kind = "symlink";
                const target = try string(v, "target");
                try m.validateText(target);
                c.target = target;
                c.size = target.len;
            },
            .mkdir => c.kind = "dir",
            .tombstone => {},
        }
    }
    return result;
}

fn identifier(name: S) !void {
    if (name.len == 0 or name.len > 128 or eq(name, ".") or eq(name, "..")) return error.invalid_request;
    for (name) |ch| if (!std.ascii.isAlphanumeric(ch) and mem.findScalar(u8, "._-", ch) == null) return error.invalid_request;
}

fn actorName(name: S) !void {
    if (name.len == 0 or name.len > 128) return error.invalid_request;
    for (name) |ch| if (!std.ascii.isAlphanumeric(ch) and mem.findScalar(u8, "._@:-", ch) == null) return error.invalid_request;
}

fn projectName(project: S) !void {
    const slash = mem.findScalar(u8, project, '/') orelse return error.invalid_request;
    try identifier(project[0..slash]);
    try identifier(project[slash + 1 ..]);
}

fn refName(ref: S) !void {
    if (ref.len > 256 or !eq(try m.path(ref), ref)) return error.invalid_request;
    for (ref) |ch| if (ch <= 32 or ch == 127) return error.invalid_request;
}

fn generatedId(r: *R, prefix: S) !S {
    return (try r.db.one("SELECT ? || '_' || lower(hex(randomblob(8)))", .{prefix})) orelse error.storage_unavailable;
}

const Access = struct {
    repo: S,
    role: S,
    branch: S,

    fn writable(self: Access, actor: S, ref: S) bool {
        if (eq(self.role, "maintainer")) return true;
        const heads = "refs/heads/";
        if (eq(ref, self.branch) or (mem.startsWith(u8, ref, heads) and eq(ref[heads.len..], self.branch))) return false;
        const stacks = "stacks/";
        if (mem.startsWith(u8, ref, stacks)) {
            const rest = ref[stacks.len..];
            return rest.len > actor.len and rest[actor.len] == '/' and eq(rest[0..actor.len], actor);
        }
        return eq(self.role, "contributor");
    }
};

fn readAccess(r: *R, project: S) !Access {
    if (!r.permits(project)) return error.forbidden;
    const row = try r.db.query(
        \\SELECT s.default_branch,coalesce(a.role,CASE WHEN s.visibility='public' THEN 'viewer' END)
        \\FROM snap_repos s LEFT JOIN snap_acl a ON a.repo=s.id AND a.actor=? WHERE s.id=?
    , .{ r.actor, project });
    defer row.deinit();
    if (!try row.next()) {
        if (try r.db.exists("SELECT 1 FROM projects p WHERE p.id=? AND (p.account=? OR p.visibility='public' OR EXISTS(SELECT 1 FROM members WHERE project=p.id AND actor=?))", .{ project, r.actor, r.actor })) return error.invalid_request;
        return error.not_found;
    }
    if (row.isNull(1)) return error.forbidden;
    return .{ .repo = project, .branch = try row.copy(0), .role = try row.copy(1) };
}

pub fn grantRole(r: *R, project: S, actor: S, role: S) !void {
    try actorName(actor);
    if (!eq(role, "maintainer") and !eq(role, "contributor") and !eq(role, "viewer")) return error.invalid_request;
    if (!eq((try readAccess(r, project)).role, "maintainer")) return error.forbidden;
    try r.db.run("INSERT OR REPLACE INTO snap_acl VALUES(?,?,?)", .{ project, actor, role });
}

pub fn revokeRole(r: *R, project: S, actor: S) !void {
    try actorName(actor);
    const acl = try readAccess(r, project);
    if (!eq(acl.role, "maintainer") and !eq(actor, r.actor)) return error.forbidden;
    if (!try r.db.exists("SELECT 1 FROM snap_acl WHERE repo=? AND role='maintainer' AND actor<>?", .{ project, actor })) return error.invalid_request;
    try r.db.run("DELETE FROM snap_acl WHERE repo=? AND actor=?", .{ project, actor });
}

fn addRepo(r: *R, project: S, branch: S, visibility: S, role: S) !void {
    try projectName(project);
    try actorName(r.actor);
    try refName(branch);
    if (!eq(visibility, "private") and !eq(visibility, "public")) return error.invalid_request;
    if (try r.db.exists("SELECT 1 FROM projects WHERE id=? UNION ALL SELECT 1 FROM snap_repos WHERE id=?", .{ project, project })) return error.conflict;
    const org = project[0..mem.findScalar(u8, project, '/').?];
    if (!eq(org, r.actor) and try r.db.exists("SELECT 1 FROM projects WHERE account=?", .{org})) return error.forbidden;
    try r.db.run("INSERT INTO snap_repos VALUES(?,?,?,?)", .{ project, branch, visibility, r.now });
    try r.db.run("INSERT INTO snap_acl VALUES(?,?,?)", .{ project, r.actor, role });
}

pub fn createRepo(r: *R, project: S, branch: S, visibility: S) !void {
    try addRepo(r, project, branch, visibility, "maintainer");
    _ = try publish(r, project, branch, null, &.{}, "chore: initialize repository");
}

pub fn create(r: *R, project: S) !void {
    try createRepo(r, project, "main", "private");
}

fn list(r: *R) !h.Response {
    const Repo = struct { id: S, org: S, name: S, defaultBranch: S, visibility: S, createdAt: i64 };
    var repos: std.ArrayList(Repo) = .empty;
    const rows = try r.db.query("SELECT id,default_branch,visibility,created_at FROM snap_repos WHERE visibility='public' OR EXISTS(SELECT 1 FROM snap_acl WHERE repo=id AND actor=?) ORDER BY id", .{r.actor});
    defer rows.deinit();
    while (try rows.next()) {
        if (!r.permits(rows.text(0))) continue;
        const id = try rows.copy(0);
        const slash = mem.findScalar(u8, id, '/') orelse return error.corrupt_object;
        try repos.append(r.a, .{ .id = id, .org = id[0..slash], .name = id[slash + 1 ..], .defaultBranch = try rows.copy(1), .visibility = try rows.copy(2), .createdAt = rows.int(3) });
    }
    return json(r, 200, .{ .repos = repos.items });
}

fn scope(r: *R, hash: S, kind: S, value: S) !void {
    try r.db.run("INSERT OR IGNORE INTO snap_scopes VALUES(?,?,?)", .{ hash, kind, value });
}

/// Historic sandbox attachments permanently end the fresh-uploader exception.
/// Only current overlay rows can grant access, and those require a live ACL.
fn authorize(r: *R, hash: S) !void {
    if (try r.db.exists(
        \\SELECT 1 FROM snap_scopes WHERE sha=? AND (kind='public' OR
        \\ (kind='uploader' AND value=? AND (? OR NOT EXISTS(
        \\  SELECT 1 FROM snap_scopes WHERE sha=? AND kind IN ('repo','sandbox')))))
    , .{ hash, r.actor, r.repos == null, hash })) return;
    const rows = try r.db.query(
        \\SELECT id FROM snap_repos WHERE id IN (
        \\ SELECT value FROM snap_scopes WHERE sha=? AND kind='repo'
        \\ UNION ALL SELECT o.repo FROM snap_overlay o JOIN snap_access a ON a.sandbox=o.sandbox
        \\ WHERE o.sha=? AND a.actor=?)
        \\ AND (visibility='public' OR EXISTS(SELECT 1 FROM snap_acl WHERE repo=id AND actor=?))
    , .{ hash, hash, r.actor, r.actor });
    defer rows.deinit();
    while (try rows.next()) if (r.permits(rows.text(0))) return;
    return error.forbidden;
}

fn saveObject(r: *R, data: S, expected: ?S) !S {
    if (data.len > m.max_blob) return error.invalid_request;
    const hash = try m.sha(r.a, data);
    if (expected) |requested| if (!eq(hash, requested)) return error.corrupt_object;
    // A fresh verified copy also repairs corrupt bytes at the same address.
    try r.db.run("INSERT OR REPLACE INTO snap_objects VALUES(?,?)", .{ hash, h.Blob{ .data = data } });
    return hash;
}

fn getObject(r: *R, hash: S) !S {
    const bytes = (try r.db.one("SELECT data FROM snap_objects WHERE sha=? AND length(data)<=?", .{ hash, m.max_blob })) orelse return error.corrupt_object;
    if (!eq(try m.sha(r.a, bytes), hash)) return error.corrupt_object;
    return bytes;
}

const BlobInfo = struct { size: usize, oid: [20]u8 };

fn verifyFile(r: *R, hash: S) !BlobInfo {
    try authorize(r, hash);
    const row = try r.db.query("SELECT data FROM snap_objects WHERE sha=? AND length(data)<=?", .{ hash, m.max_blob });
    defer row.deinit();
    if (!try row.next()) return error.corrupt_object;
    // Hash in place. A commit can reference many large files.
    const bytes = row.text(0);
    if (!eq(try m.sha(r.a, bytes), hash)) return error.corrupt_object;
    return .{ .size = bytes.len, .oid = m.gitHash("blob", bytes) };
}

fn batch(r: *R) !h.Response {
    const requested = try array(try body(r, false), "sha256s");
    if (requested.len > 128) return error.invalid_request;
    const hashes = try r.a.alloc(S, requested.len);
    var total: usize = 0;
    for (requested, hashes) |v, *hash| {
        if (v != .string) return error.invalid_request;
        hash.* = try m.cleanSha(r.a, v.string);
        try authorize(r, hash.*);
        const row = try r.db.query("SELECT length(data) FROM snap_objects WHERE sha=?", .{hash.*});
        defer row.deinit();
        if (!try row.next()) return error.corrupt_object;
        total += @intCast(row.int(0));
        if (total > 32 * 1024 * 1024) return error.invalid_request;
    }
    const out = try r.a.alloc(u8, 8 + 68 * hashes.len + total);
    @memcpy(out[0..4], "BCH1");
    mem.writeInt(u32, out[4..8], @intCast(hashes.len), .little);
    var p = out[8..];
    for (hashes) |hash| {
        const bytes = try getObject(r, hash);
        @memcpy(p[0..64], hash);
        mem.writeInt(u32, p[64..68], @intCast(bytes.len), .little);
        @memcpy(p[68..][0..bytes.len], bytes);
        p = p[68 + bytes.len ..];
    }
    return .{ .mime = "application/octet-stream", .body = out };
}

fn head(r: *R, repo: S, ref: S) !?S {
    return r.db.one("SELECT head FROM snap_refs WHERE repo=? AND name=?", .{ repo, ref });
}

fn resolve(r: *R, repo: S, ref: S) !S {
    return (try head(r, repo, ref)) orelse error.not_found;
}

fn getCommit(r: *R, repo: S, id: S) !m.Commit {
    const c = try record(r, m.Commit, try r.db.one("SELECT record FROM snap_commits WHERE repo=? AND id=?", .{ repo, id }));
    if (!eq(c.repoId, repo) or !eq(c.commitId, id)) return error.corrupt_object;
    return c;
}

fn tree(r: *R, c: m.Commit) ![]m.Entry {
    return m.decode(r.a, try getObject(r, c.manifestSha256)) catch return error.corrupt_object;
}

fn moveRef(r: *R, c: m.Commit, ref: S, entries: []const m.Entry) !void {
    try r.db.run("INSERT OR IGNORE INTO snap_commits VALUES(?,?,?)", .{ c.repoId, c.commitId, try stringify(r, c) });
    try r.db.run("INSERT OR REPLACE INTO snap_refs VALUES(?,?,?)", .{ c.repoId, ref, c.commitId });
    try scope(r, c.manifestSha256, "repo", c.repoId);
    for (entries) |e| if (e.kind == .file) try scope(r, e.sha256, "repo", c.repoId);
}

fn verifyEntries(r: *R, entries: []m.Entry) !m.Oids {
    var oids: m.Oids = .empty;
    var sizes: std.StringHashMapUnmanaged(usize) = .empty;
    for (entries) |*e| {
        if (e.kind != .file) continue;
        const cached = try sizes.getOrPut(r.a, e.sha256);
        if (!cached.found_existing) {
            const info = try verifyFile(r, e.sha256);
            cached.value_ptr.* = info.size;
            try oids.put(r.a, e.sha256, info.oid);
        }
        e.size = cached.value_ptr.*;
    }
    return oids;
}

fn publish(r: *R, repo: S, ref: S, parent: ?m.Commit, entries: []m.Entry, message: S) !m.Commit {
    const oids = try verifyEntries(r, entries);
    const manifest = try saveObject(r, try m.encode(r.a, entries), null);
    const oid = try m.treeOid(r.a, entries, oids);
    const c = try m.commit(r.a, repo, manifest, oid, parent, r.actor, @divFloor(r.now, 1000), message);
    try moveRef(r, c, ref, entries);
    return c;
}

fn commit(r: *R, acl: Access) !h.Response {
    const v = try body(r, false);
    const ref = try string(v, "targetRef");
    const message = try string(v, "message");
    const base = try optionalString(v, "baseCommitId");
    const expected = try optionalString(v, "expectedHeadCommitId");
    const delta = try changes(r, try array(v, "delta"), false);
    try refName(ref);
    if (!acl.writable(r.actor, ref)) return error.forbidden;
    const current = try head(r, acl.repo, ref);
    if (expected) |id| if (!eq(current orelse return error.conflict, id)) return error.conflict;
    if (base) |id| if (current) |old| if (!eq(id, old)) return error.conflict;
    const parent = if (base orelse current) |id| try getCommit(r, acl.repo, id) else null;
    const entries = try m.apply(r.a, if (parent) |c| try tree(r, c) else &.{}, delta);
    const c = try publish(r, acl.repo, ref, parent, entries, message);
    try track(r, acl.repo, ref, c.commitId, false);
    return json(r, 201, c);
}

const Stack = struct {
    stackId: S,
    repoId: S,
    owner: S,
    displayName: S,
    baseRef: S,
    baseCommitId: S,
    headRef: S,
    commitIds: []const S = &.{},
    status: S = "open",
    createdAt: i64,
    updatedAt: i64,
};

fn writeStack(r: *R, stack: Stack) !void {
    try r.db.run("INSERT INTO snap_stacks VALUES(?,?,?,?) ON CONFLICT(repo,id) DO UPDATE SET record=excluded.record", .{ stack.repoId, stack.stackId, stack.headRef, try stringify(r, stack) });
}

fn track(r: *R, repo: S, ref: S, id: S, landing: bool) !void {
    const raw = (try r.db.one("SELECT record FROM snap_stacks WHERE repo=? AND head_ref=?", .{ repo, ref })) orelse return;
    var stack = try record(r, Stack, raw);
    if (!eq(stack.status, "open")) {
        if (landing) return error.conflict;
        return;
    }
    for (stack.commitIds) |previous| if (eq(previous, id)) return;
    stack.commitIds = try mem.concat(r.a, S, &.{ stack.commitIds, &.{id} });
    stack.updatedAt = r.now;
    try writeStack(r, stack);
}

fn createStack(r: *R, acl: Access) !h.Response {
    const v = try body(r, true);
    const base = (try optionalString(v, "baseRef")) orelse acl.branch;
    try refName(base);
    const id = try generatedId(r, "stk");
    const ref = try fmt(r.a, "stacks/{s}/{s}", .{ r.actor, id });
    const stack: Stack = .{
        .stackId = id,
        .repoId = acl.repo,
        .owner = r.actor,
        .displayName = (try optionalString(v, "name")) orelse id,
        .baseRef = base,
        .baseCommitId = try resolve(r, acl.repo, base),
        .headRef = ref,
        .createdAt = r.now,
        .updatedAt = r.now,
    };
    if (try head(r, acl.repo, ref) != null) return error.conflict;
    try r.db.run("INSERT INTO snap_refs VALUES(?,?,?)", .{ acl.repo, ref, stack.baseCommitId });
    try writeStack(r, stack);
    return json(r, 201, stack);
}

fn updateStack(r: *R, acl: Access, stack_id: S, landing: bool) !h.Response {
    const maintainer = eq(acl.role, "maintainer");
    if (landing and !maintainer) return error.forbidden;
    var stack = try record(r, Stack, try r.db.one("SELECT record FROM snap_stacks WHERE repo=? AND id=?", .{ acl.repo, stack_id }));
    if (!eq(stack.status, "open")) return error.conflict;
    if (!maintainer and !eq(stack.owner, r.actor)) return error.forbidden;
    const current = try resolve(r, acl.repo, stack.baseRef);
    const advanced = !eq(current, stack.baseCommitId);
    if (!advanced and !landing) return json(r, 200, stack);
    if (advanced and landing) return error.conflict;
    const parent = try getCommit(r, acl.repo, current);
    const top = try getCommit(r, acl.repo, try resolve(r, acl.repo, stack.headRef));
    const theirs = try tree(r, top);
    stack.updatedAt = r.now;
    if (landing) {
        // An exact head_ref match identifies a parent stack. An ordinary
        // stacks/... fork is a valid target but does not have a stack row.
        const c = try publish(r, acl.repo, stack.baseRef, parent, theirs, try fmt(r.a, "Land stack {s}", .{stack_id}));
        try track(r, acl.repo, stack.baseRef, c.commitId, true);
        stack.status = "landed";
        try writeStack(r, stack);
        return json(r, 200, c);
    }
    const old = try tree(r, try getCommit(r, acl.repo, stack.baseCommitId));
    const merged = switch (try m.merge(r.a, old, try tree(r, parent), theirs)) {
        .entries => |entries| entries,
        .conflicts => |paths| return json(r, 409, .{ .tag = "HubConflictError", .@"error" = try fmt(r.a, "rebase conflict in {s}", .{try mem.join(r.a, ", ", paths)}) }),
    };
    const message = try fmt(r.a, "rebase: {s} onto {s}", .{ stack_id, current[0..@min(current.len, 8)] });
    const c = try publish(r, acl.repo, stack.headRef, parent, merged, message);
    stack.baseCommitId = current;
    stack.commitIds = &.{c.commitId};
    try writeStack(r, stack);
    return json(r, 200, stack);
}

const Mount = struct { repoId: S, ref: S, baseCommitId: S, writable: bool };
const Sandbox = struct {
    sandboxId: S,
    owner: S,
    allowedActors: []const S = &.{},
    generation: u64 = 1,
    mounts: []Mount,
    overlay: []m.Change = &.{},
    parentSandboxId: ?S = null,
    updatedAt: i64,
    callerActor: ?S = null,

    fn response(self: Sandbox, r: *R, status: u16) !h.Response {
        var result = self;
        result.callerActor = r.actor;
        return json(r, status, result);
    }

    fn save(self: Sandbox, r: *R, status: u16) !h.Response {
        if (status == 201 and try r.db.exists("SELECT 1 FROM snap_sandboxes WHERE id=?", .{self.sandboxId})) return error.conflict;
        try r.db.run("INSERT OR REPLACE INTO snap_sandboxes VALUES(?,?)", .{ self.sandboxId, try stringify(r, self) });
        if (status == 201) {
            try r.db.run("INSERT INTO snap_access VALUES(?,?)", .{ self.sandboxId, self.owner });
            for (self.allowedActors) |actor| try r.db.run("INSERT OR IGNORE INTO snap_access VALUES(?,?)", .{ self.sandboxId, actor });
        }
        try r.db.run("DELETE FROM snap_overlay WHERE sandbox=?", .{self.sandboxId});
        for (self.overlay) |change| if (change.sha256) |hash| {
            try scope(r, hash, "sandbox", self.sandboxId);
            try r.db.run("INSERT OR IGNORE INTO snap_overlay VALUES(?,?,?)", .{ hash, self.sandboxId, change.repoId.? });
        };
        return self.response(r, status);
    }
};

fn mounts(r: *R, values: []const V, initial: bool) ![]Mount {
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    const result = try r.a.alloc(Mount, values.len);
    for (values, result) |v, *mount| {
        const repo = try string(v, "repoId");
        if ((try seen.getOrPut(r.a, repo)).found_existing) return error.invalid_request;
        if (!initial) {
            if (v.object.get("writable")) |flag| if (flag != .bool) return error.invalid_request;
        }
        const acl = try readAccess(r, repo);
        const ref = if (initial and (v.object.get("ref") orelse V.null) == .null) acl.branch else try string(v, "ref");
        try refName(ref);
        const current = try resolve(r, repo, ref);
        const base = if (initial) current else try string(v, "baseCommitId");
        if (!initial) _ = try getCommit(r, repo, base);
        mount.* = .{ .repoId = repo, .ref = ref, .baseCommitId = base, .writable = acl.writable(r.actor, ref) };
    }
    return result;
}

/// Sandbox sharing is set by a trusted caller. The HTTP creation route
/// always passes an empty list, regardless of request body contents.
pub fn createSandbox(r: *R, allowed_actors: []const S) !h.Response {
    for (allowed_actors) |actor| try actorName(actor);
    const v = try body(r, true);
    const id = (try optionalString(v, "sandboxId")) orelse try generatedId(r, "sbx");
    try identifier(id);
    const box: Sandbox = .{
        .sandboxId = id,
        .owner = r.actor,
        .allowedActors = allowed_actors,
        .updatedAt = r.now,
        .mounts = if (v.object.contains("mounts")) try mounts(r, try array(v, "mounts"), true) else &.{},
    };
    return box.save(r, 201);
}

fn validateOverlay(r: *R, box: Sandbox) !void {
    var mounted: std.StringHashMapUnmanaged(void) = .empty;
    for (box.mounts) |mount| try mounted.put(r.a, mount.repoId, {});
    var sizes: std.StringHashMapUnmanaged(usize) = .empty;
    for (box.overlay) |*change| {
        if (!mounted.contains(change.repoId orelse return error.invalid_request)) return error.invalid_request;
        if (change.op == .put) {
            const hash = change.sha256 orelse return error.invalid_request;
            const cached = try sizes.getOrPut(r.a, hash);
            if (!cached.found_existing) cached.value_ptr.* = (try verifyFile(r, hash)).size;
            change.size = cached.value_ptr.*;
        }
    }
}

fn sandbox(r: *R, id: S) !h.Response {
    var box = try record(r, Sandbox, try r.db.one("SELECT record FROM snap_sandboxes WHERE id=?", .{id}));
    if (!try r.db.exists("SELECT 1 FROM snap_access WHERE sandbox=? AND actor=?", .{ id, r.actor })) return error.forbidden;
    for (box.mounts) |mount| _ = try readAccess(r, mount.repoId);
    const p = r.path;
    if (r.method == .GET and p.len == 3) return box.response(r, 200);
    if (r.method == .POST and p.len == 4 and eq(p[3], "fork")) {
        const v = try body(r, true);
        const destination = (try optionalString(v, "newSandboxId")) orelse try generatedId(r, "sbx");
        try identifier(destination);
        if (try r.db.exists("SELECT 1 FROM snap_sandboxes WHERE id=?", .{destination})) return error.conflict;
        try validateOverlay(r, box);
        for (box.mounts) |*mount| {
            const acl = try readAccess(r, mount.repoId);
            if (!acl.writable(r.actor, mount.ref)) {
                const ref = try fmt(r.a, "stacks/{s}/{s}", .{ r.actor, destination });
                try refName(ref);
                if (try head(r, mount.repoId, ref) != null) return error.conflict;
                try r.db.run("INSERT INTO snap_refs VALUES(?,?,?)", .{ mount.repoId, ref, mount.baseCommitId });
                mount.ref = ref;
            }
            mount.writable = true;
        }
        const fork: Sandbox = .{ .sandboxId = destination, .owner = r.actor, .updatedAt = r.now, .parentSandboxId = id, .mounts = box.mounts, .overlay = box.overlay };
        return fork.save(r, 201);
    }
    if (r.method == .PUT and p.len == 4 and eq(p[3], "overlay")) {
        if (!eq(box.owner, r.actor)) return error.forbidden;
        const v = try body(r, false);
        box.overlay = try changes(r, try array(v, "overlay"), true);
        if (try natural(v, "expectedGeneration", 9007199254740991)) |generation| if (generation != box.generation) return error.conflict;
        if (v.object.contains("mounts")) {
            box.mounts = try mounts(r, try array(v, "mounts"), false);
        } else {
            for (box.mounts) |*mount| {
                const acl = try readAccess(r, mount.repoId);
                mount.writable = acl.writable(r.actor, mount.ref);
            }
        }
        try validateOverlay(r, box);
        box.generation += 1;
        box.updatedAt = r.now;
        return box.save(r, 200);
    }
    return error.not_found;
}

const Store = struct {
    manager: S,
    key: S,
    os: S,
    arch: S,
    lockfileHash: S,
    manifestSha256: S,
    entryCount: usize,
    createdAt: i64,
};

fn managerName(manager: S) !void {
    if (!eq(manager, "pnpm") and !eq(manager, "bun")) return error.invalid_request;
}

fn getStore(r: *R, manager: S, key: S) !?Store {
    const data = (try r.db.one("SELECT record FROM snap_stores WHERE manager=? AND name=?", .{ manager, key })) orelse return null;
    return try record(r, Store, data);
}

/// Trusted callers publish all three names in the same transaction.
pub fn registerPackageStore(r: *R, manager: S, key: S, os: S, arch: S, lockfile: S, input: []const m.Entry) !Store {
    try managerName(manager);
    for ([_]S{ key, os, arch }) |name| try identifier(name);
    const alias = try fmt(r.a, "{s}-{s}", .{ os, arch });
    if (eq(key, "latest") or eq(key, alias)) return error.invalid_request;
    const incoming = try r.a.dupe(m.Entry, input);
    for (incoming) |*entry| {
        entry.path = try m.path(entry.path);
        if (entry.kind == .file) {
            entry.sha256 = try m.cleanSha(r.a, entry.sha256);
        } else {
            entry.sha256 = m.zero;
            entry.size = 0;
        }
        if (entry.kind == .symlink) {
            const target = entry.target orelse @as(S, "");
            try m.validateText(target);
            entry.size = target.len;
            entry.target = target;
        } else entry.target = null;
        const perms = entry.mode & 0o7777;
        entry.mode = switch (entry.kind) {
            .file => 0o100000 | (if (entry.mode == 0) @as(u32, 0o644) else perms),
            .dir => 0o040000 | (if (entry.mode == 0) @as(u32, 0o755) else perms),
            .symlink => 0o120000 | (if (perms == 0) @as(u32, 0o777) else perms),
        };
    }
    const entries = try m.apply(r.a, incoming, &.{});
    _ = try verifyEntries(r, entries);
    const bytes = try m.encode(r.a, entries);
    const hash = try m.sha(r.a, bytes);
    const pinned = try getStore(r, manager, key);
    if (pinned) |old| if (!eq(old.key, key) or !eq(old.manifestSha256, hash)) return error.conflict;
    if (try getStore(r, manager, alias)) |old| if (eq(old.key, alias) or !eq(old.os, os) or !eq(old.arch, arch)) return error.conflict;
    _ = try saveObject(r, bytes, hash);
    const store: Store = .{ .manager = manager, .key = key, .os = os, .arch = arch, .lockfileHash = lockfile, .manifestSha256 = hash, .entryCount = entries.len, .createdAt = r.now };
    for ([_]S{ key, alias, "latest" }) |name| {
        if (pinned != null and eq(name, key)) continue;
        try r.db.run("INSERT OR REPLACE INTO snap_stores VALUES(?,?,?)", .{ manager, name, try stringify(r, store) });
    }
    try scope(r, hash, "public", "");
    for (entries) |e| if (e.kind == .file) try scope(r, e.sha256, "public", "");
    return store;
}

fn dispatch(r: *R) !h.Response {
    const p = r.path;
    for (p) |part| if (mem.findScalar(u8, part, '/') != null) return error.invalid_request;
    if (p.len < 2 or !eq(p[0], "v1")) return error.not_found;
    if (eq(p[1], "stores") and r.method == .GET and p.len == 5 and eq(p[4], "tree.sfs1")) {
        try managerName(p[2]);
        const store = (try getStore(r, p[2], p[3])) orelse return error.not_found;
        return .{ .body = try getObject(r, store.manifestSha256), .mime = "application/octet-stream", .etag = try fmt(r.a, "\"{s}\"", .{store.manifestSha256}), .cache = if (eq(store.key, p[3])) "public, max-age=31536000, immutable" else "public, no-cache" };
    }
    if (r.actor.len == 0) return error.unauthenticated;
    if (eq(p[1], "blobs") and p.len == 3) {
        if (r.method == .PUT) {
            const hash = try saveObject(r, r.body, if (eq(p[2], "auto")) null else try m.cleanSha(r.a, p[2]));
            try scope(r, hash, "uploader", r.actor);
            return json(r, 201, .{ .sha256 = hash, .size = r.body.len });
        }
        if (r.method == .POST and eq(p[2], "batch")) return batch(r);
        if (r.method == .GET) {
            const hash = try m.cleanSha(r.a, p[2]);
            try authorize(r, hash);
            return .{ .body = try getObject(r, hash), .mime = "application/octet-stream" };
        }
    }
    if (eq(p[1], "sandboxes")) {
        if (p.len == 2 and r.method == .POST) return createSandbox(r, &.{});
        if (p.len >= 3) return sandbox(r, p[2]);
    }
    if (eq(p[1], "repos")) {
        if (p.len == 2 and r.method == .GET) return list(r);
        if (p.len < 5) return error.not_found;
        const repo = try fmt(r.a, "{s}/{s}", .{ p[2], p[3] });
        if (!r.permits(repo)) return error.unauthenticated;
        const acl = try readAccess(r, repo);
        if (eq(p[4], "refs") and r.method == .GET and p.len >= 6) {
            const ref = try mem.join(r.a, "/", p[5..]);
            return json(r, 200, .{ .repoId = repo, .defaultBranch = acl.branch, .ref = ref, .commitId = try resolve(r, repo, ref), .role = acl.role, .writable = acl.writable(r.actor, ref) });
        }
        if (eq(p[4], "commits")) {
            if (p.len == 5 and r.method == .POST) return commit(r, acl);
            if (p.len >= 6 and r.method == .GET) {
                const c = try getCommit(r, repo, p[5]);
                if (p.len == 6) return json(r, 200, c);
                if (p.len == 7 and eq(p[6], "tree.json")) return json(r, 200, .{ .entries = try tree(r, c) });
                if (p.len == 7 and eq(p[6], "tree.sfs1")) return .{ .body = try getObject(r, c.manifestSha256), .mime = "application/octet-stream" };
            }
        }
        if (eq(p[4], "stacks") and r.method == .POST) {
            if (p.len == 5) return createStack(r, acl);
            if (p.len == 7 and (eq(p[6], "rebase") or eq(p[6], "land"))) return updateStack(r, acl, p[5], eq(p[6], "land"));
        }
    }
    return error.not_found;
}

pub fn handle(r: *R) !h.Response {
    return dispatch(r) catch |err| {
        const status: u16 = switch (err) {
            error.invalid_request => 400,
            error.unauthenticated => 401,
            error.forbidden => 403,
            error.not_found => 404,
            error.conflict => 409,
            error.corrupt_object => 500,
            else => return err,
        };
        const tag: S = switch (status) {
            400 => "HubInvalidInputError",
            401 => "HubAuthError",
            403 => "HubPermissionError",
            404 => "HubNotFoundError",
            409 => "HubConflictError",
            else => "HubCorruptionError",
        };
        return r.json(status, .{ .@"error" = @errorName(err), .tag = tag });
    };
}

test "snapshot repository creation, role and default ref" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const db = try h.Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try db.exec(schema);
    try db.exec("CREATE TABLE projects(id TEXT,account TEXT,visibility TEXT);CREATE TABLE members(project TEXT,actor TEXT);BEGIN IMMEDIATE;");
    var r: R = .{ .a = arena.allocator(), .db = db, .method = .GET, .now = 12000, .actor = "ada" };
    try create(&r, "org/demo");
    try grantRole(&r, "org/demo", "grace", "contributor");
    r.actor = "grace";
    try r.target("/v1/repos/org/demo/refs/main");
    const response = try handle(&r);
    try std.testing.expectEqual(200, response.status);
    try std.testing.expect(mem.find(u8, response.body, "\"writable\":false") != null);
}

test {
    _ = @import("snapshot_tests.zig");
}

const peer_api = @import("snapshot_peer.zig");

pub fn syncHttp(r: *R, io: std.Io, url: S, project: S, ref: S, token: ?S, expected: ?S) !void {
    try actorName(r.actor);
    var peer = try peer_api.HttpPeer.init(r.a, io, url, r.actor, token);
    defer peer.deinit();
    _ = try syncFromPeer(r, &peer, project, ref, .{ .expectedHeadCommitId = expected });
}

pub const SyncOptions = struct {
    visibility: S = "private",
    expectedHeadCommitId: ?S = null,
};

fn sameHead(left: ?S, right: ?S) bool {
    if (left) |id| return eq(id, right orelse return false);
    return right == null;
}

/// Call with a dedicated connection, before serving requests. Fetch each
/// missing blob into a temporary table, never keeping a write transaction
/// open across network I/O. Recheck the head, ACLs and every local grant
/// under the same write lock that publishes the destination.
pub fn syncFromPeer(r: *R, peer: anytype, project: S, ref: S, options: SyncOptions) !m.Commit {
    try actorName(r.actor);
    try projectName(project);
    try refName(ref);
    if (!r.permits(project)) return error.forbidden;
    const remote = try peer.resolveRef(r.a, project, ref);
    if (!eq(remote.repoId, project) or !eq(remote.ref, ref)) return error.corrupt_object;
    if (!eq(remote.role, "maintainer") and !eq(remote.role, "contributor") and !eq(remote.role, "viewer")) return error.invalid_request;
    try refName(remote.defaultBranch);
    try identifier(remote.commitId);
    const c = try peer.getCommit(r.a, project, remote.commitId);
    if (!eq(c.repoId, project) or !eq(c.commitId, remote.commitId)) return error.corrupt_object;
    const manifest = try peer.getTreeSfs1(r.a, project, remote.commitId);
    if (!eq(try m.sha(r.a, manifest), c.manifestSha256)) return error.corrupt_object;
    const entries = try m.decode(r.a, manifest);
    const previous = try head(r, project, ref);
    if (options.expectedHeadCommitId) |id| if (!sameHead(previous, id)) return error.conflict;
    if (try r.db.exists("SELECT 1 FROM snap_repos WHERE id=?", .{project})) {
        if (!(try readAccess(r, project)).writable(r.actor, ref)) return error.forbidden;
    }

    try r.db.exec("CREATE TEMP TABLE snap_incoming(sha TEXT PRIMARY KEY,data BLOB NOT NULL)");
    defer r.db.exec("DROP TABLE temp.snap_incoming") catch |err| std.log.err("peer staging cleanup failed: {t}", .{err});
    var sizes: std.StringHashMapUnmanaged(usize) = .empty;
    for (entries) |e| {
        if (e.kind != .file) continue;
        const slot = try sizes.getOrPut(r.a, e.sha256);
        if (!slot.found_existing) {
            if (verifyFile(r, e.sha256)) |file| {
                slot.value_ptr.* = file.size;
            } else |err| {
                if (err != error.forbidden) return err;
                var scratch = std.heap.ArenaAllocator.init(std.heap.c_allocator);
                defer scratch.deinit();
                const data = try peer.getBlob(scratch.allocator(), e.sha256);
                if (data.len > m.max_blob or data.len != e.size or !eq(try m.sha(scratch.allocator(), data), e.sha256)) return error.corrupt_object;
                try r.db.run("INSERT INTO temp.snap_incoming VALUES(?,?)", .{ e.sha256, h.Blob{ .data = data } });
                slot.value_ptr.* = data.len;
            }
        }
        if (slot.value_ptr.* != e.size) return error.corrupt_object;
    }

    try r.db.exec("BEGIN IMMEDIATE");
    errdefer r.db.exec("ROLLBACK") catch |err| std.log.err("peer publication rollback failed: {t}", .{err});
    if (!sameHead(previous, try head(r, project, ref))) return error.conflict;
    if (try r.db.exists("SELECT 1 FROM snap_repos WHERE id=?", .{project})) {
        if (!(try readAccess(r, project)).writable(r.actor, ref)) return error.forbidden;
    } else try addRepo(r, project, remote.defaultBranch, options.visibility, remote.role);
    if (try r.db.one("SELECT record FROM snap_commits WHERE repo=? AND id=?", .{ project, c.commitId })) |old| {
        if (!eq(old, try stringify(r, c))) return error.conflict;
    }
    var keys = sizes.keyIterator();
    while (keys.next()) |hash| {
        if (!try r.db.exists("SELECT 1 FROM temp.snap_incoming WHERE sha=?", .{hash.*})) _ = try verifyFile(r, hash.*);
    }
    try r.db.exec("INSERT OR REPLACE INTO snap_objects SELECT sha,data FROM temp.snap_incoming");
    _ = try saveObject(r, manifest, c.manifestSha256);
    try moveRef(r, c, ref, entries);
    try r.db.exec("COMMIT");
    return c;
}
