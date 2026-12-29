const std = @import("std");
const h = @import("common.zig");
const obj = @import("objects.zig");
const pack = @import("pack.zig");
const auth = @import("auth.zig");
const Str = h.Str;
const Request = h.Request;
const Response = h.Response;
const eq = h.eq;
const fmt = std.fmt.allocPrint;
pub const limits = .{
    .packBytes = 32 << 20,
    .packObjects = 20000,
    .objectBytes = 32 << 20,
    .treeBytes = 16 << 20,
    .commitBytes = 1 << 20,
    .packInflatedBytes = 128 << 20,
    .deltaPackInflatedBytes = 48 << 20,
    .fileBytes = 100 << 20,
    .partBytes = 8 << 20,
    .fileParts = 64,
    .bytesAtOnce = 512 << 20,
    .batchBlobs = 512,
    .batchBytes = 16 << 20,
    .missingOids = 10000,
    .pageEntries = 10000,
    .pageRows = 1000,
    .pageBytes = 4 << 20,
    .pushCommits = 5000,
    .pushObjects = 100000,
    .trashDays = 30,
};
pub const schema = @embedFile("schema.sql");

const graph = @import("graph.zig");
const read = @import("read.zig");
const V = h.Value;
const mem = std.mem;

fn field(v: V, key: Str) !?V {
    if (v != .object) return error.invalid_request;
    return v.object.get(key);
}

fn optional(v: V, key: Str) !?Str {
    const s = (try field(v, key)) orelse return null;
    if (s != .string) return error.invalid_request;
    return s.string;
}

fn string(v: V, key: Str) !Str {
    return try optional(v, key) orelse error.invalid_request;
}

fn flag(v: V, key: Str) !bool {
    const b = try field(v, key) orelse return false;
    if (b != .bool) return error.invalid_request;
    return b.bool;
}

fn strings(r: *Request, v: V, key: Str, max: usize) ![]const Str {
    const list = try field(v, key) orelse return error.invalid_request;
    if (list != .array or list.array.items.len > max) return error.invalid_request;
    const out = try r.a.alloc(Str, list.array.items.len);
    for (out, list.array.items) |*s, x| {
        if (x != .string) return error.invalid_request;
        s.* = x.string;
    }
    return out;
}

fn identifier(s: Str) bool {
    if (s.len == 0 or s.len > 128 or eq(s, ".") or eq(s, "..")) return false;
    for (s) |b| if (!std.ascii.isAlphanumeric(b) and mem.findScalar(u8, "._-", b) == null) return false;
    return true;
}

fn branchName(s: Str) !void {
    if (s.len == 0 or s.len > 255 or s[s.len - 1] == '.' or s[0] == '-' or eq(s, "@") or eq(s, "HEAD") or mem.find(u8, s, "..") != null or mem.find(u8, s, "@{") != null or
        mem.findAny(u8, s, " ~^:?*[\\") != null or !std.unicode.utf8ValidateSlice(s)) return error.invalid_request;
    for (s) |b| if (b < 32 or b == 127) return error.invalid_request;
    var it = mem.splitScalar(u8, s, '/');
    while (it.next()) |part| if (part.len == 0 or part[0] == '.' or mem.endsWith(u8, part, ".lock")) return error.invalid_request;
}

fn encode(r: *Request, s: Str) !Str {
    const hex = "0123456789ABCDEF";
    var out: std.ArrayList(u8) = .empty;
    for (s) |b| {
        if (std.ascii.isAlphanumeric(b) or mem.findScalar(u8, "-_.!~*'()", b) != null) try out.append(r.a, b) else try out.appendSlice(r.a, &.{ '%', hex[b >> 4], hex[b & 15] });
    }
    return out.items;
}

fn limit(r: *Request) !usize {
    const number = r.query("limit") orelse return limits.pageRows;
    const n = std.fmt.parseUnsigned(usize, number, 10) catch return error.invalid_request;
    if (n == 0) return error.invalid_request;
    return @min(n, limits.pageRows);
}

fn tagged(r: *Request, tag: Str, value: anytype) !Response {
    const quoted = try fmt(r.a, "\"{s}\"", .{tag});
    if (eq(r.query("known") orelse "", tag) or eq(r.header("if-none-match") orelse "", quoted)) return .{ .status = 304, .etag = quoted };
    var result = try r.json(200, value);
    result.etag = quoted;
    return result;
}

pub const Project = struct {
    project: Str,
    account: Str,
    name: Str,
    format: Str = "git",
    visibility: Str,
    role: Str,
    defaultBranch: Str,
    revision: ?i64,
    branches: ?i64,

    pub fn write(p: Project, r: *Request, branch: ?Str) !void {
        if (branch) |name| try branchName(name);
        if (eq(p.role, "maintainer")) return;
        if (!eq(p.role, "contributor")) return error.read_only;
        if (branch) |name| {
            if (eq(name, p.defaultBranch)) return error.read_only;
            if (mem.startsWith(u8, name, "stacks/") and !mem.startsWith(u8, name, try fmt(r.a, "stacks/{s}/", .{r.actor}))) return error.read_only;
        }
    }
};

pub fn open(r: *Request, account: Str, repo: Str) !Project {
    if (!identifier(account) or !identifier(repo)) return error.project_not_found;
    const project = try fmt(r.a, "{s}/{s}", .{ account, repo });
    if (!r.permits(project)) return error.project_not_found;
    const row = try r.db.query(
        \\SELECT p.visibility,p.default_branch,p.revision,(SELECT count(*) FROM branches WHERE project=p.id),m.role
        \\ FROM projects p LEFT JOIN members m ON m.project=p.id AND m.actor=? WHERE p.id=?
    , .{ r.actor, project });
    defer row.deinit();
    if (!try row.next()) {
        if (try r.db.exists("SELECT 1 FROM snap_repos p LEFT JOIN snap_acl a ON a.repo=p.id AND a.actor=? WHERE p.id=? AND (a.role IS NOT NULL OR p.visibility='public')", .{ r.actor, project })) return error.snapshot_project;
        return error.project_not_found;
    }
    const visibility = try row.copy(0);
    const role: Str = if (eq(account, r.actor)) "maintainer" else if (!row.isNull(4)) try row.copy(4) else if (eq(visibility, "public")) "viewer" else return error.project_not_found;
    return .{ .project = project, .account = account, .name = repo, .visibility = visibility, .defaultBranch = try row.copy(1), .role = role, .revision = row.int(2), .branches = row.int(3) };
}

fn create(r: *Request) !Response {
    const v = try r.parse();
    const project = try string(v, "project");
    const slash = mem.findScalar(u8, project, '/') orelse return error.invalid_request;
    const account = project[0..slash];
    const repo = project[slash + 1 ..];
    if (!identifier(account) or !identifier(repo)) return error.invalid_request;
    if (!eq(account, r.actor) or !r.permits(project)) return error.account_forbidden;
    const id = try string(v, "requestId");
    const visibility = try optional(v, "visibility") orelse "private";
    const default = try optional(v, "defaultBranch") orelse "main";
    try branchName(default);
    if ((!eq(visibility, "private") and !eq(visibility, "public")) or id.len == 0 or id.len > 256) return error.invalid_request;
    if (try r.db.one("SELECT request_id FROM projects WHERE id=?", .{project})) |previous| {
        if (!eq(previous, id)) return error.project_exists;
        return r.json(200, try open(r, account, repo));
    }
    if (try r.db.exists("SELECT 1 FROM snap_repos WHERE id=?", .{project})) return error.project_exists;
    try r.db.run("INSERT INTO projects(id,account,name,visibility,default_branch,request_id) VALUES(?,?,?,?,?,?)", .{ project, account, repo, visibility, default, id });
    return r.json(201, try open(r, account, repo));
}

fn catalog(r: *Request) !Response {
    const rows = try r.db.query(
        \\SELECT id,visibility,default_branch,role FROM (
        \\ SELECT p.id,NULL AS visibility,NULL AS default_branch,NULL AS role FROM projects p
        \\ WHERE p.account=?1 OR EXISTS (SELECT 1 FROM members m WHERE m.project=p.id AND m.actor=?1)
        \\ UNION ALL SELECT p.id,p.visibility,p.default_branch,a.role FROM snap_repos p JOIN snap_acl a ON a.repo=p.id WHERE a.actor=?1)
        \\ WHERE id>?2 ORDER BY id
    , .{ r.actor, r.query("after") orelse "" });
    defer rows.deinit();
    const max = try limit(r);
    var list: std.ArrayList(Project) = .empty;
    var next: ?Str = null;
    while (try rows.next()) {
        if (!r.permits(rows.text(0))) continue;
        if (list.items.len == max) {
            next = list.items[list.items.len - 1].project;
            break;
        }
        const id = try rows.copy(0);
        const i = mem.findScalar(u8, id, '/') orelse return error.corrupt_object;
        const project: Project = if (rows.isNull(1)) try open(r, id[0..i], id[i + 1 ..]) else .{
            .project = id,
            .account = id[0..i],
            .name = id[i + 1 ..],
            .format = "snapshot",
            .visibility = try rows.copy(1),
            .defaultBranch = try rows.copy(2),
            .role = try rows.copy(3),
            .branches = null,
            .revision = null,
        };
        try list.append(r.a, project);
    }
    const version = try obj.sha256(r.a, try std.json.Stringify.valueAlloc(r.a, .{ .projects = list.items, .next = next }, .{}));
    return tagged(r, version, .{ .projects = list.items, .version = version, .next = next });
}

fn members(r: *Request, p: Project, suffix: []const Str) !Response {
    if (r.repos != null) return error.read_only;
    const actor = if (suffix.len == 1) suffix[0] else "";
    if (!eq(p.role, "maintainer") and !(r.method == .DELETE and eq(r.actor, actor))) return error.read_only;
    if (r.method == .GET and suffix.len == 0) {
        const Member = struct { actor: Str, role: Str, owner: bool };
        var list: std.ArrayList(Member) = .empty;
        try list.append(r.a, .{ .actor = p.account, .role = "maintainer", .owner = true });
        const rows = try r.db.query("SELECT actor,role FROM members WHERE project=? ORDER BY actor", .{p.project});
        defer rows.deinit();
        while (try rows.next()) {
            if (list.items.len == limits.pageRows) return error.batch_too_large;
            try list.append(r.a, .{ .actor = try rows.copy(0), .role = try rows.copy(1), .owner = false });
        }
        return r.json(200, .{ .members = list.items });
    }
    if (!auth.name(actor) or eq(actor, p.account)) return error.invalid_request;
    if (r.method == .DELETE) {
        try r.db.run("DELETE FROM members WHERE project=? AND actor=?", .{ p.project, actor });
        return r.json(200, .{ .actor = actor });
    }
    if (r.method != .PUT) return error.route_not_found;
    const role = try string(try r.parse(), "role");
    if (!eq(role, "maintainer") and !eq(role, "contributor") and !eq(role, "viewer")) return error.invalid_request;
    try r.db.run("INSERT INTO members VALUES(?,?,?) ON CONFLICT(project,actor) DO UPDATE SET role=excluded.role", .{ p.project, actor, role });
    return r.json(200, .{ .actor = actor, .role = role, .owner = false });
}

const Base = struct { branch: Str, commit: Str, head: ?Str, behind: bool };
pub const Branch = struct {
    name: Str,
    head: Str,
    tree: Str,
    base: ?Base,
    owner: Str,
    createdAt: i64,
    updatedAt: i64,
    revision: i64,
};
fn getBranch(r: *Request, p: Project, name: Str) !?Branch {
    const row = try r.db.query(
        \\SELECT b.head,c.tree,b.owner,b.created,b.updated,b.revision,b.base,b.fork,s.head
        \\ FROM branches b JOIN commits c ON c.project=b.project AND c.oid=b.head
        \\ LEFT JOIN branches s ON s.project=b.project AND s.name=b.base WHERE b.project=? AND b.name=?
    , .{ p.project, name });
    defer row.deinit();
    if (!try row.next()) return null;
    const base: ?Base = if (row.isNull(7)) null else .{
        .branch = try row.copy(6),
        .commit = try row.copy(7),
        .head = if (row.isNull(8)) null else try row.copy(8),
        .behind = !row.isNull(8) and !eq(row.text(7), row.text(8)),
    };
    return .{ .name = name, .head = try row.copy(0), .tree = try row.copy(1), .owner = try row.copy(2), .createdAt = row.int(3), .updatedAt = row.int(4), .revision = row.int(5), .base = base };
}

fn require(r: *Request, p: Project, name: Str) !Branch {
    return try getBranch(r, p, name) orelse error.branch_not_found;
}

fn listBranches(r: *Request, p: Project) !Response {
    const max = try limit(r);
    const raw = r.query("since") orelse "";
    for (raw) |c| if (!std.ascii.isDigit(c)) return error.invalid_request;
    const since: i64 = if (raw.len == 0) -1 else std.fmt.parseUnsigned(i64, raw, 10) catch return error.invalid_request;
    const reset = since > p.revision.?;
    const rows = try r.db.query(
        \\SELECT name,encoded,deleted FROM (
        \\ SELECT name,encoded,revision,0 AS deleted FROM branches WHERE project=?1
        \\ UNION ALL SELECT name,encoded,revision,1 FROM deletions WHERE project=?1 AND ?2>=0)
        \\ WHERE encoded>?3 AND revision>?2 ORDER BY encoded
    , .{ p.project, if (reset) @as(i64, -1) else since, r.query("after") orelse "" });
    defer rows.deinit();
    var list: std.ArrayList(Branch) = .empty;
    var deleted: std.ArrayList(Str) = .empty;
    var next: ?Str = null;
    var bytes: usize = 0;
    var last: Str = "";
    while (try rows.next()) {
        const name = try rows.copy(0);
        const branch = if (rows.int(2) == 1) null else try require(r, p, name);
        bytes += if (branch) |b| (try std.json.Stringify.valueAlloc(r.a, b, .{})).len else name.len * 6 + 2;
        if (list.items.len + deleted.items.len == max or bytes > limits.pageBytes) {
            next = last;
            break;
        }
        last = try rows.copy(1);
        if (branch) |b| try list.append(r.a, b) else try deleted.append(r.a, name);
    }
    const version = try fmt(r.a, "{d}", .{p.revision.?});
    return tagged(r, version, .{ .project = p.project, .revision = p.revision, .reset = reset, .deleted = deleted.items, .branches = list.items, .next = next });
}

fn advance(r: *Request, p: Project) !i64 {
    const row = try r.db.query("UPDATE projects SET revision=revision+1 WHERE id=? RETURNING revision", .{p.project});
    defer row.deinit();
    if (!try row.next()) return error.project_not_found;
    const revision = row.int(0);
    if (try row.next()) return error.storage_unavailable;
    return revision;
}

fn writeBranch(r: *Request, p: Project, name: Str, head: Str, source: ?Str, id: ?Str, restored: ?Str) !Branch {
    const revision = try advance(r, p);
    try r.db.run("DELETE FROM deletions WHERE project=? AND name=?", .{ p.project, name });
    var base: ?Str = null;
    var fork: ?Str = null;
    if (!eq(name, p.defaultBranch)) {
        const parent = source orelse p.defaultBranch;
        if (!eq(parent, name)) {
            if (try getBranch(r, p, parent)) |b| {
                fork = if (eq(b.head, head)) head else try graph.common(r, p.project, head, b.head);
                if (fork != null) base = parent;
            }
        }
    }
    try r.db.run(
        \\INSERT INTO branches(project,name,encoded,head,owner,created,updated,revision,base,fork,request_id,restored)
        \\ VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project,name) DO UPDATE SET
        \\ head=excluded.head,updated=excluded.updated,revision=excluded.revision,base=excluded.base,fork=excluded.fork
    , .{ p.project, name, try encode(r, name), head, r.actor, r.now, r.now, revision, base, fork, id, restored });
    return require(r, p, name);
}

fn createBranch(r: *Request, p: Project, name: Str) !Response {
    try p.write(r, name);
    const v = try r.parse();
    const id = try string(v, "requestId");
    if (id.len == 0 or id.len > 256) return error.invalid_request;
    if (try getBranch(r, p, name)) |branch| {
        if (!eq(branch.owner, r.actor) or !try r.db.exists("SELECT 1 FROM branches WHERE project=? AND name=? AND request_id=?", .{ p.project, name, id })) return error.branch_exists;
        return r.json(200, branch);
    }
    var head: Str = undefined;
    var source: ?Str = null;
    const from = try field(v, "from") orelse V{ .object = .empty };
    if (try optional(from, "commit")) |commit| {
        if (try field(from, "branch") != null or !obj.valid(commit)) return error.invalid_request;
        head = commit;
        try graph.verify(r, p.project, head, false);
    } else {
        source = try optional(from, "branch") orelse p.defaultBranch;
        head = (try require(r, p, source.?)).head;
    }
    return r.json(201, try writeBranch(r, p, name, head, source, id, null));
}

fn expectHead(r: *Request, expected: ?Str, current: ?Str) !void {
    if (expected == null and current == null) return;
    if (current != null and expected != null and eq(expected.?, current.?)) return;
    try r.detail(.{ .expected = expected, .current = current });
    return error.head_moved;
}

const Push = struct { applied: bool, previousHead: ?Str, branch: Branch };
pub fn push(r: *Request, p: Project, name: Str, expected: ?Str, head: Str, force: bool, shallow: bool) !Push {
    try p.write(r, name);
    if (!obj.valid(head) or (expected != null and !obj.valid(expected.?))) return error.invalid_request;
    const current = try getBranch(r, p, name);
    if (current) |b| {
        if ((eq(head, b.head) or expected == null or !eq(expected.?, b.head)) and try graph.ancestor(r, p.project, head, b.head))
            return .{ .applied = false, .previousHead = expected, .branch = b };
    }
    try expectHead(r, expected, if (current) |b| b.head else null);
    try graph.verify(r, p.project, head, shallow);
    var source: ?Str = null;
    if (current) |b| {
        if (!try graph.ancestor(r, p.project, b.head, head)) {
            if (!force) {
                try r.detail(.{ .current = b.head, .head = head });
                return error.not_fast_forward;
            }
            _ = try moveToTrash(r, p, b, "replaced");
        }
        if (b.base) |base| source = base.branch;
    }
    return .{ .applied = true, .previousHead = expected, .branch = try writeBranch(r, p, name, head, source, null, null) };
}

const Trash = struct { id: Str, name: Str, head: Str, reason: Str, deletedAt: i64, recoverableUntil: i64 };
fn moveToTrash(r: *Request, p: Project, b: Branch, reason: Str) !Trash {
    const id = (try r.db.one("SELECT lower(hex(randomblob(16)))", .{})).?;
    const expires = r.now + limits.trashDays * 86400000;
    try r.db.run("INSERT INTO trash VALUES(?,?,?,?,?,?,?,?)", .{ id, p.project, b.name, b.head, b.owner, reason, r.now, expires });
    try r.db.run("INSERT INTO saved_branches SELECT ?,created,base,fork,request_id FROM branches WHERE project=? AND name=?", .{ id, p.project, b.name });
    return .{ .id = id, .name = b.name, .head = b.head, .reason = reason, .deletedAt = r.now, .recoverableUntil = expires };
}
fn entry(rows: h.Rows) !Trash {
    return .{ .id = try rows.copy(0), .name = try rows.copy(2), .head = try rows.copy(3), .reason = try rows.copy(5), .deletedAt = rows.int(6), .recoverableUntil = rows.int(7) };
}
pub fn remove(r: *Request, p: Project, name: Str, expected: Str) !Trash {
    try p.write(r, name);
    if (eq(name, p.defaultBranch)) return error.default_branch;
    if (!obj.valid(expected)) return error.invalid_request;
    const b = try getBranch(r, p, name) orelse {
        const row = try r.db.query("SELECT * FROM trash WHERE project=? AND name=? AND head=? AND reason='deleted' AND expires>? ORDER BY deleted DESC LIMIT 1", .{ p.project, name, expected, r.now });
        defer row.deinit();
        if (try row.next()) return entry(row);
        return error.branch_not_found;
    };
    try expectHead(r, expected, b.head);
    const moved = try moveToTrash(r, p, b, "deleted");
    const revision = try advance(r, p);
    try r.db.run("INSERT INTO deletions VALUES(?,?,?,?)", .{ p.project, name, try encode(r, name), revision });
    try r.db.run("DELETE FROM branches WHERE project=? AND name=?", .{ p.project, name });
    return moved;
}

fn trash(r: *Request, p: Project, path: []const Str) !Response {
    try p.write(r, null);
    if (r.method == .GET and path.len == 0) {
        const max = try limit(r);
        const rows = try r.db.query("SELECT * FROM trash WHERE project=? AND expires>? AND id>? ORDER BY id", .{ p.project, r.now, r.query("after") orelse "" });
        defer rows.deinit();
        var list: std.ArrayList(Trash) = .empty;
        var next: ?Str = null;
        while (try rows.next()) {
            if (list.items.len == max) {
                next = list.items[list.items.len - 1].id;
                break;
            }
            try list.append(r.a, try entry(rows));
        }
        return r.json(200, .{ .entries = list.items, .next = next });
    }
    const purge = r.method == .DELETE and path.len == 1;
    if (!purge and !(r.method == .POST and path.len == 2 and eq(path[1], "restore"))) return error.route_not_found;
    const id = path[0];
    const as = if (r.body.len == 0 or purge) null else try optional(try r.parse(), "as");
    const row = try r.db.query("SELECT * FROM trash WHERE project=? AND id=? AND expires>?", .{ p.project, id, r.now });
    defer row.deinit();
    if (!try row.next()) {
        if (purge) return r.json(200, .{ .id = id });
        if (try r.db.one("SELECT name FROM branches WHERE project=? AND restored=?", .{ p.project, id })) |name| {
            if (as == null or eq(as.?, name)) return r.json(200, try require(r, p, name));
        }
        return error.trash_not_found;
    }
    const old = try entry(row);
    const owner = try row.copy(4);
    if (purge and !eq(owner, r.actor) and !eq(p.role, "maintainer")) return error.read_only;
    if (purge) {
        try r.db.run("DELETE FROM trash WHERE project=? AND id=?", .{ p.project, id });
        try graph.collect(r, p.project, old.head);
        return r.json(200, .{ .id = id });
    }
    const name = as orelse old.name;
    try p.write(r, name);
    if (try getBranch(r, p, name) != null) return error.branch_exists;
    // Preserve the original owner and base even when the parent has
    // since disappeared. A restored branch cannot be its own base.
    const revision = try advance(r, p);
    try r.db.run("DELETE FROM deletions WHERE project=? AND name=?", .{ p.project, name });
    try r.db.run(
        \\INSERT INTO branches(project,name,encoded,head,owner,created,updated,revision,base,fork,request_id,restored)
        \\ SELECT ?1,?2,?3,?4,?5,created,?6,?7,CASE WHEN base!=?2 THEN base END,CASE WHEN base!=?2 THEN fork END,request_id,id
        \\ FROM saved_branches WHERE id=?8
    , .{ p.project, name, try encode(r, name), old.head, owner, r.now, revision, id });
    const result = try require(r, p, name);
    try r.db.run("DELETE FROM trash WHERE project=? AND id=?", .{ p.project, id });
    return r.json(200, result);
}

fn file(r: *Request, p: Project, v: V) !Response {
    const oid = try string(v, "oid");
    const size = try field(v, "size") orelse return error.invalid_request;
    if (size != .integer or size.integer < 0 or !obj.valid(oid)) return error.invalid_request;
    if (size.integer > limits.fileBytes) return error.object_too_large;
    const parts = try strings(r, v, "parts", limits.fileParts);
    var compressed: std.ArrayList(u8) = .empty;
    for (parts) |sha| {
        const row = try r.db.query("SELECT data FROM parts WHERE project=? AND sha=?", .{ p.project, sha });
        defer row.deinit();
        if (!try row.next()) {
            try r.detail(.{ .missing = &[_]Str{sha} });
            return error.parts_missing;
        }
        const data = row.text(0);
        if (!eq(sha, try obj.sha256(r.a, data))) return error.corrupt_object;
        if (compressed.items.len + data.len > limits.packInflatedBytes) return error.pack_too_large;
        try compressed.appendSlice(r.a, data);
    }
    var used: usize = 0;
    const data = pack.inflate(r.a, compressed.items, @intCast(size.integer), &used) catch return error.invalid_object;
    const o = try obj.Object.make(r.a, .blob, data);
    if (!eq(o.oid, oid) or used != compressed.items.len) return error.invalid_object;
    try o.store(r, p.project);
    return r.json(200, .{ .oid = oid, .size = size.integer });
}

fn usage(r: *Request, account: Str) !Response {
    if (!eq(account, r.actor) or r.repos != null) return error.account_forbidden;
    const row = try r.db.query(
        \\SELECT SUM(length(data)),SUM(kind='blob'),SUM(CASE WHEN kind!='blob' THEN length(data) ELSE 0 END),SUM(kind!='blob')
        \\ FROM objects WHERE account=?
    , .{account});
    defer row.deinit();
    if (!try row.next()) return error.storage_unavailable;
    return r.json(200, .{ .account = account, .uniqueBytes = row.int(0), .files = row.int(1), .metadataBytes = row.int(2), .metadataObjects = row.int(3) });
}

pub fn handle(r: *Request) !Response {
    const path = r.path[2..];
    if (path.len == 3 and eq(path[0], "accounts") and eq(path[2], "usage") and r.method == .GET) return usage(r, path[1]);
    if (path.len == 0 or !eq(path[0], "projects")) return error.route_not_found;
    if (path.len == 1) return switch (r.method) {
        .GET => catalog(r),
        .POST => create(r),
        else => error.route_not_found,
    };
    if (path.len < 3) return error.route_not_found;
    const p = try open(r, path[1], path[2]);
    const rest = path[3..];
    if (rest.len == 0) return if (r.method == .GET) r.json(200, p) else error.route_not_found;
    const area = rest[0];
    if (eq(area, "members")) return members(r, p, rest[1..]);
    if (eq(area, "trash")) return trash(r, p, rest[1..]);
    if (eq(area, "branches")) {
        if (rest.len == 1 and r.method == .GET) return listBranches(r, p);
        if (rest.len < 2) return error.route_not_found;
        const name = rest[1];
        try branchName(name);
        if (rest.len == 2) return switch (r.method) {
            .GET => r.json(200, try require(r, p, name)),
            .PUT => createBranch(r, p, name),
            .DELETE => r.json(200, try remove(r, p, name, r.query("expectedHead") orelse return error.invalid_request)),
            else => error.route_not_found,
        };
        if (rest.len != 3 or r.method != .POST) return error.route_not_found;
        const v = try r.parse();
        const value = try field(v, "expectedHead") orelse return error.invalid_request;
        const expected = switch (value) {
            .null => null,
            .string => value.string,
            else => return error.invalid_request,
        };
        if (eq(rest[2], "push")) return r.json(200, try push(r, p, name, expected, try string(v, "head"), try flag(v, "force"), try flag(v, "allowShallow")));
        if (eq(rest[2], "update")) {
            try p.write(r, name);
            const b = try require(r, p, name);
            const old = expected orelse return error.invalid_request;
            if (!obj.valid(old)) return error.invalid_request;
            const dry = try flag(v, "dryRun");
            const target = if (b.base) |base| base.head else null;
            const included = target == null or try graph.ancestor(r, p.project, target.?, b.head);
            if (!(included and try graph.ancestor(r, p.project, old, b.head))) try expectHead(r, old, b.head);
            if (included) return r.json(200, .{ .status = "current", .previousHead = old, .branch = b });
            const onto = target.?;
            const fast = try graph.ancestor(r, p.project, b.head, onto);
            const head = if (fast) onto else try @import("merge.zig").update(r, p.project, b, onto, dry);
            const after = if (dry) b else (try push(r, p, name, b.head, head, false, false)).branch;
            return r.json(200, .{ .status = if (fast) @as(Str, "fast_forward") else "merged", .previousHead = b.head, .branch = after });
        }
        return error.route_not_found;
    }
    if ((r.method == .GET and ((rest.len == 2 and (eq(area, "trees") or eq(area, "commits") or eq(area, "blobs"))) or (rest.len == 1 and eq(area, "compare")))) or
        (r.method == .POST and eq(area, "blobs") and rest.len == 2 and eq(rest[1], "batch"))) return read.handle(r, p.project, rest);
    if (r.method != .POST) return error.route_not_found;
    if (rest.len == 2 and eq(area, "objects") and eq(rest[1], "missing")) {
        var missing: std.ArrayList(Str) = .empty;
        for (try strings(r, try r.parse(), "oids", limits.missingOids)) |oid| if (!try graph.exists(r, p.project, oid)) {
            try missing.append(r.a, oid);
        };
        return r.json(200, .{ .missing = missing.items });
    }
    if (rest.len != 1) return error.route_not_found;
    if (eq(area, "pack")) {
        const v = try r.parse();
        const out = try graph.send(r, p.project, try strings(r, v, "want", limits.missingOids), try strings(r, v, "have", limits.missingOids), 0);
        return .{ .mime = "application/x-git-packed-objects", .body = out.bytes };
    }
    try p.write(r, null);
    if (eq(area, "packs")) {
        const count = try pack.ingest(r, p.project, r.body);
        return r.json(200, .{ .pack = try obj.sha256(r.a, r.body), .objects = count });
    }
    if (eq(area, "parts")) {
        const sha = try obj.sha256(r.a, r.body);
        try r.db.run("INSERT INTO parts VALUES(?,?,?,?) ON CONFLICT(project,sha) DO UPDATE SET at=excluded.at", .{ p.project, sha, h.Blob{ .data = r.body }, r.now });
        return r.json(200, .{ .part = sha });
    }
    if (eq(area, "files")) return file(r, p, try r.parse());
    return error.route_not_found;
}

test "git branch name constraints" {
    try branchName("feature/ui");
    for ([_]Str{ "foo.lock", "bad@{name", "a/../x", ".git", "a//b", "-option", "a~b", "@" }) |bad| try std.testing.expectError(error.invalid_request, branchName(bad));
}
