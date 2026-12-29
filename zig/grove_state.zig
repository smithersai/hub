//! Shared UI state, issues, chat and paired agents for one repository.
//! The caller owns the transaction and rolls back on any error. Times are epoch seconds.
const std = @import("std");
const h = @import("common.zig");
const c = @import("system");
const Str = h.Str;
const Db = h.Db;

const pair_seconds = 3 * 60;
/// An approved agent that stays silent this long must pair again.
const agent_seconds = 30 * 24 * 60 * 60;
const seen_interval = 30;
const max_title = 256;
const max_message = 64 << 10;
const max_file = 1 << 20;

pub const Message = struct { author: Str, body: Str, created: i64 };
pub const Issue = struct {
    id: i64,
    title: Str,
    body: Str,
    author: Str,
    created: i64,
    open: bool,
    comments: []const Message,
};
pub const Agent = struct { id: Str, name: Str, location: Str, branch: Str };
/// `name` is empty until an agent claims the code.
pub const Pairing = struct { code: Str, name: Str };
pub const State = struct {
    version: i64,
    branch: Str,
    path: Str,
    tab: Str,
    issues: []const Issue,
    selected: i64,
    chat: []const Message,
    agents: []const Agent,
    pairing: ?Pairing,
    query: Str,
    scroll: i64,
    dialog: Str,
    title: Str,
    body: Str,
};

const Tab = enum { code, issues, changes, runs, chat };

const Action = enum {
    tab,
    branch,
    open,
    select,
    search,
    scroll,
    dialog,
    draft,
    issue,
    comment,
    toggle,
    chat,
    pair,
    connect,
    approve,
    revoke,
    cancel_pair,
    refresh,
    edit,
    discard,

    fn humanOnly(action: Action) bool {
        return switch (action) {
            .pair, .approve, .revoke, .cancel_pair => true,
            else => false,
        };
    }
};

pub fn init(db: Db) !void {
    try db.exec(
        \\CREATE TABLE IF NOT EXISTS grove_ui(
        \\  id INTEGER PRIMARY KEY CHECK(id=1),
        \\  version INTEGER NOT NULL DEFAULT 1,
        \\  branch TEXT NOT NULL DEFAULT '',
        \\  path TEXT NOT NULL DEFAULT '',
        \\  tab TEXT NOT NULL DEFAULT 'code',
        \\  selected INTEGER NOT NULL DEFAULT 0,
        \\  query TEXT NOT NULL DEFAULT '',
        \\  scroll INTEGER NOT NULL DEFAULT 0,
        \\  dialog TEXT NOT NULL DEFAULT '',
        \\  title TEXT NOT NULL DEFAULT '',
        \\  body TEXT NOT NULL DEFAULT ''
        \\);
        \\INSERT OR IGNORE INTO grove_ui(id) VALUES(1);
        \\CREATE TABLE IF NOT EXISTS grove_issues(
        \\  id INTEGER PRIMARY KEY,
        \\  title TEXT NOT NULL,
        \\  body TEXT NOT NULL,
        \\  author TEXT NOT NULL,
        \\  created INTEGER NOT NULL,
        \\  open INTEGER NOT NULL DEFAULT 1
        \\);
        \\-- A message without an issue belongs to the repository chat.
        \\CREATE TABLE IF NOT EXISTS grove_messages(
        \\  id INTEGER PRIMARY KEY,
        \\  issue INTEGER REFERENCES grove_issues(id),
        \\  author TEXT NOT NULL,
        \\  body TEXT NOT NULL,
        \\  created INTEGER NOT NULL
        \\);
        \\CREATE INDEX IF NOT EXISTS grove_messages_issue ON grove_messages(issue, id);
        \\-- token holds the SHA-256 of the bearer token, never the token.
        \\CREATE TABLE IF NOT EXISTS grove_agents(
        \\  id TEXT PRIMARY KEY,
        \\  name TEXT NOT NULL,
        \\  location TEXT NOT NULL,
        \\  branch TEXT NOT NULL DEFAULT '',
        \\  token TEXT NOT NULL UNIQUE,
        \\  approved INTEGER NOT NULL DEFAULT 0,
        \\  created INTEGER NOT NULL,
        \\  seen INTEGER NOT NULL
        \\);
        \\CREATE TABLE IF NOT EXISTS grove_pairing(
        \\  id INTEGER PRIMARY KEY CHECK(id=1),
        \\  code TEXT NOT NULL,
        \\  expires INTEGER NOT NULL,
        \\  agent TEXT
        \\);
    );
}

pub fn expire(db: Db, now: i64) !void {
    if (try db.exists("SELECT 1 FROM grove_pairing WHERE expires<=?", .{now})) {
        try db.run("DELETE FROM grove_agents WHERE approved=0", .{});
        try db.run("DELETE FROM grove_pairing", .{});
        try closeConnect(db);
        try bump(db);
    }
}

pub fn version(db: Db) !i64 {
    return integer(db, "SELECT version FROM grove_ui");
}

pub fn bump(db: Db) !void {
    try db.run("UPDATE grove_ui SET version=version+1", .{});
}

pub fn load(db: Db, now: i64) !State {
    const rows = try db.query("SELECT version,branch,path,tab,selected,query,scroll,dialog,title,body FROM grove_ui", .{});
    defer rows.deinit();
    if (!try rows.next()) return error.corrupt_object;
    return .{
        .version = rows.int(0),
        .branch = try rows.copy(1),
        .path = try rows.copy(2),
        .tab = try rows.copy(3),
        .selected = rows.int(4),
        .query = try rows.copy(5),
        .scroll = rows.int(6),
        .dialog = try rows.copy(7),
        .title = try rows.copy(8),
        .body = try rows.copy(9),
        .issues = try loadIssues(db),
        .chat = try loadChat(db),
        .agents = try loadAgents(db, now),
        .pairing = try loadPairing(db, now),
    };
}

fn loadIssues(db: Db) ![]const Issue {
    const rows = try db.query("SELECT id,title,body,author,created,open FROM grove_issues ORDER BY id DESC", .{});
    defer rows.deinit();
    // Walk the (issue,id) index backwards alongside the issues. Each issue
    // body is read once, even when a thread has thousands of comments.
    const replies = try db.query("SELECT issue,author,body,created FROM grove_messages WHERE issue IS NOT NULL ORDER BY issue DESC,id DESC", .{});
    defer replies.deinit();
    var more = try replies.next();
    var list: std.ArrayList(Issue) = .empty;
    while (try rows.next()) {
        var comments: std.ArrayList(Message) = .empty;
        while (more and replies.int(0) == rows.int(0)) : (more = try replies.next()) {
            try comments.append(db.a, .{ .author = try replies.copy(1), .body = try replies.copy(2), .created = replies.int(3) });
        }
        std.mem.reverse(Message, comments.items);
        try list.append(db.a, .{
            .id = rows.int(0),
            .title = try rows.copy(1),
            .body = try rows.copy(2),
            .author = try rows.copy(3),
            .created = rows.int(4),
            .open = rows.int(5) != 0,
            .comments = comments.items,
        });
    }
    if (more) return error.corrupt_object;
    return list.items;
}

fn loadChat(db: Db) ![]const Message {
    const rows = try db.query("SELECT author,body,created FROM grove_messages WHERE issue IS NULL ORDER BY id", .{});
    defer rows.deinit();
    var list: std.ArrayList(Message) = .empty;
    while (try rows.next()) try list.append(db.a, .{
        .author = try rows.copy(0),
        .body = try rows.copy(1),
        .created = rows.int(2),
    });
    return list.items;
}

fn loadAgents(db: Db, now: i64) ![]const Agent {
    const rows = try db.query("SELECT id,name,location,branch FROM grove_agents WHERE approved=1 AND seen>? ORDER BY created,id", .{now - agent_seconds});
    defer rows.deinit();
    var list: std.ArrayList(Agent) = .empty;
    while (try rows.next()) try list.append(db.a, .{
        .id = try rows.copy(0),
        .name = try rows.copy(1),
        .location = try rows.copy(2),
        .branch = try rows.copy(3),
    });
    return list.items;
}

fn loadPairing(db: Db, now: i64) !?Pairing {
    const rows = try db.query("SELECT p.code,a.name FROM grove_pairing p LEFT JOIN grove_agents a ON a.id=p.agent WHERE p.expires>?", .{now});
    defer rows.deinit();
    if (!try rows.next()) return null;
    return .{ .code = try rows.copy(0), .name = try rows.copy(1) };
}

/// An empty token is the local human, so the caller must decide who may omit it.
/// Presence updates do not bump the version, so polling agents never cause edit conflicts.
pub fn authorize(db: Db, token: Str, now: i64) !Str {
    if (token.len == 0) return "You";
    const rows = try db.query("SELECT id,name FROM grove_agents WHERE token=? AND approved=1 AND seen>?", .{ try digest(db.a, token), now - agent_seconds });
    defer rows.deinit();
    if (!try rows.next()) return error.unauthenticated;
    const id = try rows.copy(0);
    const actor = try std.fmt.allocPrint(db.a, "Agent: {s}", .{rows.text(1)});
    try db.run(
        \\UPDATE grove_agents SET seen=?1, branch=(SELECT branch FROM grove_ui)
        \\WHERE id=?2 AND (seen<=?3 OR branch<>(SELECT branch FROM grove_ui))
    , .{ now, id, now - seen_interval });
    return actor;
}

/// Returns the new bearer token for `connect` and null for every other action.
pub fn apply(db: Db, req: h.Value, actor: Str, human: bool, now: i64, edit_content: ?Str) !?Str {
    const action = std.meta.stringToEnum(Action, try string(req, "action", 32)) orelse return error.invalid_request;
    if (!human and action.humanOnly()) return error.account_forbidden;
    var token: ?Str = null;
    switch (action) {
        .tab => {
            const tab = std.meta.stringToEnum(Tab, try string(req, "tab", 16)) orelse return error.invalid_request;
            try navigate(db);
            try db.run("UPDATE grove_ui SET tab=?,query=''", .{@as(Str, @tagName(tab))});
        },
        .branch => {
            const branch = try string(req, "branch", 255);
            if (!validBranch(branch)) return error.invalid_request;
            try navigate(db);
            try db.run("UPDATE grove_ui SET branch=?,path='',query=''", .{branch});
        },
        .open => {
            const path = try string(req, "path", 4096);
            if (path.len != 0 and !validPath(path)) return error.invalid_request;
            try navigate(db);
            try db.run("UPDATE grove_ui SET path=?,query=''", .{path});
        },
        .select => {
            const id = try number(req, "selected");
            if (id != 0) try requireIssue(db, id);
            try navigate(db);
            try db.run("UPDATE grove_ui SET selected=?", .{id});
        },
        .search => try db.run("UPDATE grove_ui SET query=?,scroll=0", .{try string(req, "query", 1024)}),
        .scroll => try db.run("UPDATE grove_ui SET scroll=?", .{try number(req, "scroll")}),
        .dialog => {
            const dialog = try string(req, "dialog", 64);
            var body: Str = "";
            if (h.eq(dialog, "edit")) {
                body = edit_content orelse return error.invalid_request;
                try plain(body, max_file);
            }
            try db.run("UPDATE grove_ui SET dialog=?,title='',body=?", .{ dialog, body });
        },
        // The edit dialog drafts a whole file, so drafts share its limit.
        .draft => try db.run("UPDATE grove_ui SET title=?,body=?", .{ try string(req, "title", max_title), try string(req, "body", max_file) }),
        .issue => {
            const title = try filled(req, "title", max_title);
            const body = try string(req, "body", max_message);
            try db.run("INSERT INTO grove_issues(title,body,author,created) VALUES(?,?,?,?)", .{ title, body, actor, now });
            if (human) try db.run("UPDATE grove_ui SET selected=?,scroll=0", .{try integer(db, "SELECT last_insert_rowid()")});
            try submitted(db, human, title, body);
        },
        .comment => {
            const id = try number(req, "selected");
            const body = try filled(req, "body", max_message);
            try requireIssue(db, id);
            try post(db, id, actor, body, now);
            try submitted(db, human, "", body);
        },
        .toggle => {
            const id = try number(req, "selected");
            try requireIssue(db, id);
            try db.run("UPDATE grove_issues SET open=1-open WHERE id=?", .{id});
        },
        .chat => {
            const body = try filled(req, "body", max_message);
            try post(db, null, actor, body, now);
            try submitted(db, human, "", body);
        },
        .pair => {
            try db.run("DELETE FROM grove_agents WHERE approved=0 OR seen<=?", .{now - agent_seconds});
            const code = randomCode();
            try db.run("INSERT OR REPLACE INTO grove_pairing(id,code,expires,agent) VALUES(1,?,?,NULL)", .{ @as(Str, &code), now + pair_seconds });
        },
        .connect => token = try connect(db, req, now),
        .approve => {
            const code = try string(req, "code", 16);
            const pairing = (try findPairing(db, code, now)) orelse return error.object_not_found;
            const id = pairing.agent orelse return error.invalid_request;
            try db.run("UPDATE grove_agents SET approved=1,seen=?,branch=(SELECT branch FROM grove_ui) WHERE id=?", .{ now, id });
            try db.run("DELETE FROM grove_pairing", .{});
            try closeConnect(db);
        },
        .revoke => {
            const id = try filled(req, "id", 64);
            if (!try db.exists("SELECT 1 FROM grove_agents WHERE id=? AND approved=1", .{id})) return error.object_not_found;
            try db.run("DELETE FROM grove_agents WHERE id=?", .{id});
        },
        .cancel_pair => {
            try db.run("DELETE FROM grove_agents WHERE approved=0", .{});
            try db.run("DELETE FROM grove_pairing", .{});
            try closeConnect(db);
        },
        .refresh => {},
        .edit => {
            if (!validPath(try string(req, "path", 4096))) return error.invalid_request;
            _ = try string(req, "head", 64);
            try submitted(db, human, "", try string(req, "body", max_file));
        },
        .discard => {
            if (!validPath(try string(req, "path", 4096))) return error.invalid_request;
            try submitted(db, human, "", "");
        },
    }
    try bump(db);
    return token;
}

fn connect(db: Db, req: h.Value, now: i64) !Str {
    const code = try string(req, "code", 16);
    const name = try string(req, "name", 64);
    if (!validName(name)) return error.invalid_request;
    const location = if (req.object.get("location") == null) "" else try string(req, "location", 128);
    const pairing = (try findPairing(db, code, now)) orelse return error.unauthenticated;
    if (pairing.agent != null) return error.unauthenticated;
    if (try db.exists("SELECT 1 FROM grove_agents WHERE name=? COLLATE NOCASE AND approved=1 AND seen>?", .{ name, now - agent_seconds })) return error.conflict;

    const id = std.fmt.bytesToHex(random(8), .lower);
    const secret = std.fmt.bytesToHex(random(32), .lower);
    const token = try std.fmt.allocPrint(db.a, "grove_{s}", .{&secret});
    try db.run("INSERT INTO grove_agents(id,name,location,token,created,seen) VALUES(?,?,?,?,?,?)", .{ @as(Str, &id), name, location, try digest(db.a, token), now, now });
    try db.run("UPDATE grove_pairing SET agent=?", .{@as(Str, &id)});
    return token;
}

const Claim = struct { agent: ?Str };

/// Finds the live pairing for a typed code, ignoring case.
fn findPairing(db: Db, code: Str, now: i64) !?Claim {
    const rows = try db.query("SELECT code,agent FROM grove_pairing WHERE expires>?", .{now});
    defer rows.deinit();
    if (!try rows.next()) return null;
    const expected = rows.text(0);
    if (code.len != 8 or expected.len != 8) return null;
    var typed: [8]u8 = undefined;
    for (code, &typed) |ch, *out| out.* = std.ascii.toUpper(ch);
    if (!std.crypto.timing_safe.eql([8]u8, typed, expected[0..8].*)) return null;
    return .{ .agent = if (rows.isNull(1)) null else try rows.copy(1) };
}

/// A draft belongs to the page it was opened on. Leaving that page closes it,
/// so text drafted for one file cannot be saved to another.
fn navigate(db: Db) !void {
    try db.run("UPDATE grove_ui SET scroll=0,dialog='',title='',body=''", .{});
}

/// Clears a submitted draft. An agent's submission clears only a draft with the
/// same text, so an agent can post while the human types.
fn submitted(db: Db, human: bool, title: Str, body: Str) !void {
    try db.run("UPDATE grove_ui SET dialog='',title='',body='' WHERE ?1 OR (title=?2 AND body=?3)", .{ human, title, body });
}

fn closeConnect(db: Db) !void {
    try db.run("UPDATE grove_ui SET dialog='',title='',body='' WHERE dialog='connect'", .{});
}

fn post(db: Db, issue: ?i64, actor: Str, body: Str, now: i64) !void {
    try db.run("INSERT INTO grove_messages(issue,author,body,created) VALUES(?,?,?,?)", .{ issue, actor, body, now });
}

fn requireIssue(db: Db, id: i64) !void {
    if (!try db.exists("SELECT 1 FROM grove_issues WHERE id=?", .{id})) return error.object_not_found;
}

fn integer(db: Db, sql: Str) !i64 {
    const rows = try db.query(sql, .{});
    defer rows.deinit();
    if (!try rows.next()) return error.corrupt_object;
    return rows.int(0);
}

fn string(req: h.Value, key: Str, max: usize) !Str {
    if (req != .object) return error.invalid_request;
    const value = req.object.get(key) orelse return error.invalid_request;
    if (value != .string) return error.invalid_request;
    try plain(value.string, max);
    return value.string;
}

fn filled(req: h.Value, key: Str, max: usize) !Str {
    const value = try string(req, key, max);
    for (value) |ch| if (!std.ascii.isWhitespace(ch)) return value;
    return error.invalid_request;
}

fn number(req: h.Value, key: Str) !i64 {
    if (req != .object) return error.invalid_request;
    const value = req.object.get(key) orelse return error.invalid_request;
    if (value != .integer or value.integer < 0 or value.integer > std.math.maxInt(i32)) return error.invalid_request;
    return value.integer;
}

fn plain(value: Str, max: usize) !void {
    if (value.len > max or std.mem.findScalar(u8, value, 0) != null or !std.unicode.utf8ValidateSlice(value)) return error.invalid_request;
}

/// Printable ASCII only, so a name cannot hide or reorder text in the approval prompt.
fn validName(name: Str) bool {
    if (name.len == 0 or name[0] == ' ' or name[name.len - 1] == ' ') return false;
    for (name) |ch| if (!std.ascii.isPrint(ch)) return false;
    return true;
}

/// Git decides whether the branch exists. This only rejects options and control bytes.
fn validBranch(branch: Str) bool {
    if (branch.len != 0 and branch[0] == '-') return false;
    for (branch) |ch| if (std.ascii.isControl(ch) or ch == ' ') return false;
    return true;
}

fn validPath(path: Str) bool {
    var parts = std.mem.splitScalar(u8, path, '/');
    while (parts.next()) |part| {
        if (part.len == 0 or h.eq(part, ".") or h.eq(part, "..")) return false;
    }
    return true;
}

fn digest(a: h.Allocator, token: Str) !Str {
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(token, &hash, .{});
    return a.dupe(u8, &std.fmt.bytesToHex(hash, .lower));
}

fn random(comptime len: usize) [len]u8 {
    var bytes: [len]u8 = undefined;
    c.arc4random_buf(&bytes, len);
    return bytes;
}

/// Eight symbols carry 40 random bits. The alphabet omits 0, 1, I and O.
fn randomCode() [8]u8 {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    var code = random(8);
    for (&code) |*ch| ch.* = alphabet[ch.* & 31];
    return code;
}

const t = std.testing;

const Fixture = struct {
    arena: std.heap.ArenaAllocator,
    db: Db = undefined,

    fn setup(f: *Fixture) !void {
        f.db = try Db.open(f.arena.allocator(), ":memory:");
        try init(f.db);
    }

    fn deinit(f: *Fixture) void {
        f.db.deinit();
        f.arena.deinit();
    }

    fn send(f: *Fixture, request: anytype, actor: Str, now: i64) !?Str {
        const bytes = try std.json.Stringify.valueAlloc(f.db.a, request, .{});
        const value = try std.json.parseFromSliceLeaky(h.Value, f.db.a, bytes, .{});
        return apply(f.db, value, actor, h.eq(actor, "You"), now, "file text");
    }
};

test "unit: navigation resets the page and closes drafts" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    const first = try version(f.db);
    _ = try f.send(.{ .action = "open", .path = "src/main.zig" }, "You", 1);
    _ = try f.send(.{ .action = "search", .query = "main" }, "You", 1);
    _ = try f.send(.{ .action = "scroll", .scroll = 40 }, "You", 1);
    _ = try f.send(.{ .action = "dialog", .dialog = "edit" }, "You", 1);
    var state = try load(f.db, 1);
    try t.expectEqualStrings("file text", state.body);
    try t.expectEqual(@as(i64, 40), state.scroll);
    try t.expectEqual(first + 4, state.version);

    _ = try f.send(.{ .action = "branch", .branch = "feature/ui" }, "You", 1);
    try init(f.db);
    state = try load(f.db, 1);
    try t.expectEqualStrings("feature/ui", state.branch);
    try t.expectEqual(@as(i64, 0), state.scroll);
    for ([_]Str{ state.path, state.query, state.dialog, state.body }) |empty| try t.expectEqualStrings("", empty);
}

test "unit: issues, comments and chat stay separate" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    _ = try f.send(.{ .action = "issue", .title = "Crash", .body = "" }, "You", 5);
    const id = (try load(f.db, 5)).selected;
    _ = try f.send(.{ .action = "dialog", .dialog = "new_issue" }, "You", 5);
    _ = try f.send(.{ .action = "draft", .title = "Half", .body = "typed" }, "You", 5);
    _ = try f.send(.{ .action = "comment", .selected = id, .body = "Fixed" }, "Agent: x", 6);
    _ = try f.send(.{ .action = "toggle", .selected = id }, "Agent: x", 6);
    try t.expectEqualStrings("typed", (try load(f.db, 6)).body);
    _ = try f.send(.{ .action = "chat", .body = "Hello" }, "You", 7);

    const state = try load(f.db, 7);
    try t.expectEqual(@as(usize, 1), state.issues.len);
    try t.expect(!state.issues[0].open);
    try t.expectEqual(@as(usize, 1), state.issues[0].comments.len);
    try t.expectEqualStrings("Agent: x", state.issues[0].comments[0].author);
    try t.expectEqual(@as(usize, 1), state.chat.len);
    try t.expectEqualStrings("Hello", state.chat[0].body);
    try t.expectEqualStrings("", state.dialog);
}

test "unit: invalid fields change nothing" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    const before = try version(f.db);
    const bad = error.invalid_request;
    try t.expectError(bad, f.send(.{ .action = "unknown" }, "You", 1));
    try t.expectError(bad, f.send(.{ .path = "a" }, "You", 1));
    try t.expectError(bad, f.send(.{ .action = "tab", .tab = "admin" }, "You", 1));
    try t.expectError(bad, f.send(.{ .action = "scroll", .scroll = -1 }, "You", 1));
    try t.expectError(bad, f.send(.{ .action = "scroll", .scroll = "1" }, "You", 1));
    try t.expectError(bad, f.send(.{ .action = "chat", .body = " \n" }, "You", 1));
    try t.expectError(bad, f.send(.{ .action = "branch", .branch = "--upload-pack=x" }, "You", 1));
    for ([_]Str{ "/etc/passwd", "a/../b", "a//b", "./a", "a/" }) |path| {
        try t.expectError(bad, f.send(.{ .action = "open", .path = path }, "You", 1));
    }
    try t.expectError(error.object_not_found, f.send(.{ .action = "select", .selected = 9 }, "You", 1));
    try t.expectError(bad, apply(f.db, .null, "You", true, 1, null));
    try t.expectEqual(before, try version(f.db));
}

test "unit: an agent works only between approval and revocation" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    try t.expectEqualStrings("You", try authorize(f.db, "", 1));
    _ = try f.send(.{ .action = "pair" }, "You", 100);
    const code = (try load(f.db, 100)).pairing.?.code;
    const token = (try f.send(.{ .action = "connect", .code = code, .name = "You", .location = "laptop" }, "You", 110)).?;
    try t.expectError(error.unauthenticated, authorize(f.db, token, 110));
    try t.expectError(error.unauthenticated, f.send(.{ .action = "connect", .code = code, .name = "second" }, "You", 111));
    try t.expectEqualStrings("You", (try load(f.db, 111)).pairing.?.name);
    try t.expect(!try f.db.exists("SELECT 1 FROM grove_agents WHERE token=?", .{token}));

    try t.expectError(error.account_forbidden, f.send(.{ .action = "approve", .code = code }, "Agent: You", 112));
    _ = try f.send(.{ .action = "approve", .code = code }, "You", 112);
    try t.expectEqualStrings("Agent: You", try authorize(f.db, token, 113));
    const state = try load(f.db, 113);
    try t.expect(state.pairing == null);
    try t.expectEqual(@as(usize, 1), state.agents.len);
    try t.expectEqualStrings("laptop", state.agents[0].location);

    _ = try f.send(.{ .action = "branch", .branch = "next" }, "You", 114);
    _ = try authorize(f.db, token, 114);
    try t.expectEqualStrings("next", (try load(f.db, 114)).agents[0].branch);
    try t.expectError(error.unauthenticated, authorize(f.db, token, 114 + agent_seconds));

    _ = try f.send(.{ .action = "revoke", .id = state.agents[0].id }, "You", 115);
    try t.expectError(error.unauthenticated, authorize(f.db, token, 115));
}

test "unit: codes expire, cancellation drops the claim and names stay unique" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    _ = try f.send(.{ .action = "pair" }, "You", 0);
    const old = (try load(f.db, 0)).pairing.?.code;
    try t.expect((try load(f.db, pair_seconds)).pairing == null);
    try t.expectError(error.unauthenticated, f.send(.{ .action = "connect", .code = old, .name = "a" }, "You", pair_seconds));

    _ = try f.send(.{ .action = "connect", .code = old, .name = "a" }, "You", 1);
    _ = try f.send(.{ .action = "cancel_pair" }, "You", 2);
    try t.expectError(error.object_not_found, f.send(.{ .action = "approve", .code = old }, "You", 3));
    try t.expect(!try f.db.exists("SELECT 1 FROM grove_agents", .{}));

    _ = try f.send(.{ .action = "pair" }, "You", 4);
    const first = (try load(f.db, 4)).pairing.?.code;
    try t.expectError(error.invalid_request, f.send(.{ .action = "approve", .code = first }, "You", 4));
    _ = try f.send(.{ .action = "connect", .code = first, .name = "builder" }, "You", 4);
    _ = try f.send(.{ .action = "approve", .code = first }, "You", 4);
    _ = try f.send(.{ .action = "pair" }, "You", 5);
    const second = (try load(f.db, 5)).pairing.?.code;
    try t.expectError(error.conflict, f.send(.{ .action = "connect", .code = second, .name = "Builder" }, "You", 5));
}

test "unit: empty threads, interleaved comments and repository chat preserve exact attribution and order" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    for (0..7) |i| {
        _ = try f.send(.{ .action = "issue", .title = "duplicate", .body = "body" }, "You", i64FromIndex(i));
    }
    const ids = [_]i64{ 4, 6, 4, 2, 6, 2, 4 };
    for (ids, 0..) |id, i| {
        const author = if (i % 2 == 0) @as(Str, "You") else "Agent: Ash";
        _ = try f.send(.{ .action = "comment", .selected = id, .body = try std.fmt.allocPrint(f.db.a, "m{d}", .{i}) }, author, 200);
        _ = try f.send(.{ .action = "chat", .body = "only in chat" }, author, 200);
    }
    _ = try f.send(.{ .action = "toggle", .selected = 4 }, "You", 200);
    const s = try load(f.db, 200);
    try t.expectEqual(ids.len, s.chat.len);
    try t.expectEqual(7, s.issues.len);
    for (s.issues, 0..) |issue, index| {
        try t.expectEqual(7 - i64FromIndex(index), issue.id);
        try t.expectEqual(issue.id != 4, issue.open);
        var count: usize = 0;
        for (ids, 0..) |id, i| {
            if (id != issue.id) continue;
            try t.expect(count < issue.comments.len);
            const m = issue.comments[count];
            try t.expectEqualStrings(try std.fmt.allocPrint(f.db.a, "m{d}", .{i}), m.body);
            try t.expectEqualStrings(if (i % 2 == 0) "You" else "Agent: Ash", m.author);
            try t.expectEqualStrings("only in chat", s.chat[i].body);
            try t.expectEqual(200, m.created);
            count += 1;
        }
        try t.expectEqual(count, issue.comments.len);
    }
}

fn i64FromIndex(i: usize) i64 {
    return @intCast(i);
}

test "unit: agent submission only clears an exact draft and never changes the owner's selection" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    _ = try f.send(.{ .action = "issue", .title = "first", .body = "" }, "You", 1);
    for ([_]bool{ false, true }) |human| {
        for ([_]bool{ false, true }) |same_title| {
            for ([_]bool{ false, true }) |same_body| {
                _ = try f.send(.{ .action = "select", .selected = 1 }, "You", 2);
                _ = try f.send(.{ .action = "dialog", .dialog = "issue" }, "You", 2);
                _ = try f.send(.{ .action = "draft", .title = "Oak", .body = "葉" }, "You", 2);
                const before = try version(f.db);
                const actor: Str = if (human) "You" else "Agent: Elm";
                _ = try f.send(.{ .action = "issue", .title = if (same_title) @as(Str, "Oak") else "oak", .body = if (same_body) @as(Str, "葉") else "葉 " }, actor, 3);
                const s = try load(f.db, 3);
                const cleared = human or (same_title and same_body);
                try t.expectEqual(before + 1, s.version);
                try t.expectEqualStrings(if (cleared) "" else "Oak", s.title);
                try t.expectEqualStrings(if (cleared) "" else "葉", s.body);
                try t.expectEqualStrings(if (cleared) "" else "issue", s.dialog);
                try t.expectEqual(if (human) s.issues[0].id else 1, s.selected);
                try t.expectEqualStrings(actor, s.issues[0].author);
            }
        }
    }
}

test "unit: text and numeric boundaries count UTF-8 bytes, reject overflow and preserve the entire snapshot" {
    var f: Fixture = .{ .arena = .init(t.allocator) };
    try f.setup();
    defer f.deinit();
    const title: [256]u8 = @splat('a');
    const body: [65536]u8 = @splat('b');
    _ = try f.send(.{ .action = "issue", .title = title[0..], .body = body[0..] }, "You", 4);
    _ = try f.send(.{ .action = "scroll", .scroll = 2147483647 }, "You", 4);
    const s = try load(f.db, 4);
    try t.expectEqual(2147483647, s.scroll);
    try t.expectEqualStrings(&body, s.issues[0].body);
    const before = try std.json.Stringify.valueAlloc(f.db.a, s, .{});
    const long = try std.mem.concat(f.db.a, u8, &.{ title[0..254], "葉" });
    try t.expectError(error.invalid_request, f.send(.{ .action = "issue", .title = long, .body = "" }, "You", 4));
    try t.expectError(error.invalid_request, f.send(.{ .action = "scroll", .scroll = 2147483648 }, "You", 4));
    for ([_]Str{ "", " \r\t\n", "a\x00b", try std.mem.concat(f.db.a, u8, &.{ &body, "x" }) }) |invalid| {
        try t.expectError(error.invalid_request, f.send(.{ .action = "comment", .selected = 1, .body = invalid }, "You", 4));
        try t.expectError(error.invalid_request, f.send(.{ .action = "chat", .body = invalid }, "You", 4));
    }
    try t.expectEqualStrings(before, try std.json.Stringify.valueAlloc(f.db.a, try load(f.db, 4), .{}));
}

test "unit: each navigation action resets only its own fields and consumes one revision" {
    for ([_]Str{ "tab", "open", "branch", "select", "search", "refresh" }) |action| {
        var f: Fixture = .{ .arena = .init(t.allocator) };
        try f.setup();
        defer f.deinit();
        _ = try f.send(.{ .action = "issue", .title = "A", .body = "" }, "You", 1);
        _ = try f.send(.{ .action = "branch", .branch = "main" }, "You", 1);
        _ = try f.send(.{ .action = "open", .path = "a" }, "You", 1);
        _ = try f.send(.{ .action = "search", .query = "old" }, "You", 1);
        _ = try f.send(.{ .action = "scroll", .scroll = 41 }, "You", 1);
        _ = try f.send(.{ .action = "dialog", .dialog = "edit" }, "You", 1);
        const revision = try version(f.db);
        _ = try f.send(.{ .action = action, .tab = "issues", .branch = "develop", .path = "b", .selected = 0, .query = "new" }, "You", 2);
        const s = try load(f.db, 2);
        const keep = h.eq(action, "search") or h.eq(action, "refresh");
        try t.expectEqual(revision + 1, s.version);
        try t.expectEqualStrings(if (keep) "file text" else "", s.body);
        try t.expectEqualStrings(if (keep) "edit" else "", s.dialog);
        try t.expectEqualStrings(if (h.eq(action, "branch")) "develop" else "main", s.branch);
        try t.expectEqualStrings(if (h.eq(action, "branch")) "" else if (h.eq(action, "open")) "b" else "a", s.path);
        try t.expectEqualStrings(if (h.eq(action, "tab")) "issues" else "code", s.tab);
        try t.expectEqualStrings(if (h.eq(action, "search")) "new" else if (keep or h.eq(action, "select")) "old" else "", s.query);
        try t.expectEqual(@as(i64, if (h.eq(action, "refresh")) 41 else 0), s.scroll);
        try t.expectEqual(@as(i64, if (h.eq(action, "select")) 0 else 1), s.selected);
    }
}
