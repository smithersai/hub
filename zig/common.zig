const std = @import("std");
const c = @import("system");
pub const Allocator = std.mem.Allocator;
pub const Str = []const u8;
pub const Value = std.json.Value;

pub fn eq(a: Str, b: Str) bool {
    return std.mem.eql(u8, a, b);
}

pub const Blob = struct { data: Str };

fn check(result: c_int, workspace: bool) !void {
    // Give local clients actionable categories without returning SQLite's
    // error text (which can contain file paths or private data). Preserve
    // the existing Hub protocol for non-workspace databases.
    if (workspace) switch (result & 0xff) {
        c.SQLITE_FULL => return error.storage_full,
        c.SQLITE_READONLY, c.SQLITE_PERM => return error.storage_read_only,
        c.SQLITE_CANTOPEN => return error.storage_open_failed,
        c.SQLITE_IOERR => return error.storage_io,
        else => {},
    };
    switch (result) {
        c.SQLITE_OK => {},
        c.SQLITE_BUSY, c.SQLITE_LOCKED => return error.busy,
        c.SQLITE_CORRUPT, c.SQLITE_NOTADB => return error.corrupt_object,
        else => return error.storage_unavailable,
    }
}

/// Each request holds the database lock through its transaction. Query parameters
/// live in a statement arena until sqlite3_finalize. A row borrowed with text() expires at the next step.
pub const Db = struct {
    conn: *c.sqlite3,
    a: Allocator,
    workspace: bool = false,

    pub fn open(a: Allocator, path: Str) !Db {
        return openWithDiagnostics(a, path, false);
    }

    pub fn openWorkspace(a: Allocator, path: Str) !Db {
        return openWithDiagnostics(a, path, true);
    }

    fn openWithDiagnostics(a: Allocator, path: Str, workspace: bool) !Db {
        const name = try a.dupeSentinel(u8, path, 0);
        defer a.free(name);
        var conn: ?*c.sqlite3 = null;
        const rc = c.sqlite3_open(name.ptr, &conn);
        errdefer if (conn) |db| {
            _ = c.sqlite3_close(db);
        };
        try check(rc, workspace);
        const db: Db = .{ .conn = conn.?, .a = a, .workspace = workspace };
        try db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
        return db;
    }

    pub fn deinit(db: Db) void {
        std.debug.assert(c.sqlite3_close(db.conn) == c.SQLITE_OK);
    }

    pub fn exec(db: Db, sql: Str) !void {
        const str = try db.a.dupeSentinel(u8, sql, 0);
        defer db.a.free(str);
        try check(c.sqlite3_exec(db.conn, str.ptr, null, null, null), db.workspace);
    }

    pub fn query(db: Db, sql: Str, args: anytype) !Rows {
        var stmt: ?*c.sqlite3_stmt = null;
        try check(c.sqlite3_prepare_v2(db.conn, sql.ptr, @intCast(sql.len), &stmt, null), db.workspace);
        var rows: Rows = .{ .arena = std.heap.ArenaAllocator.init(std.heap.c_allocator), .a = db.a, .workspace = db.workspace, .stmt = stmt orelse return error.storage_unavailable };
        errdefer rows.deinit();
        inline for (args, 1..) |v, i| try rows.bind(i, v);
        return rows;
    }

    pub fn run(db: Db, sql: Str, args: anytype) !void {
        const rows = try db.query(sql, args);
        defer rows.deinit();
        while (try rows.next()) {}
    }

    pub fn one(db: Db, sql: Str, args: anytype) !?Str {
        const rows = try db.query(sql, args);
        defer rows.deinit();
        if (!try rows.next() or rows.isNull(0)) return null;
        return try rows.copy(0);
    }

    pub fn exists(db: Db, sql: Str, args: anytype) !bool {
        const rows = try db.query(sql, args);
        defer rows.deinit();
        return rows.next();
    }
};

pub const Rows = struct {
    stmt: *c.sqlite3_stmt,
    a: Allocator,
    workspace: bool,

    arena: std.heap.ArenaAllocator,

    fn bind(rows: *Rows, i: c_int, value: anytype) !void {
        const T = @TypeOf(value);
        const rc = if (T == Blob)
            c.sqlite3_bind_blob(rows.stmt, i, (try rows.arena.allocator().dupe(u8, value.data)).ptr, @intCast(value.data.len), null)
        else switch (@typeInfo(T)) {
            .null => c.sqlite3_bind_null(rows.stmt, i),
            .optional => if (value) |present| return rows.bind(i, present) else c.sqlite3_bind_null(rows.stmt, i),
            .bool => c.sqlite3_bind_int(rows.stmt, i, @intFromBool(value)),
            .int, .comptime_int => c.sqlite3_bind_int64(rows.stmt, i, @intCast(value)),
            else => blk: {
                const str: Str = value;
                break :blk c.sqlite3_bind_text(rows.stmt, i, (try rows.arena.allocator().dupe(u8, str)).ptr, @intCast(str.len), null);
            },
        };
        try check(rc, rows.workspace);
    }

    pub fn deinit(rows: Rows) void {
        _ = c.sqlite3_finalize(rows.stmt);
        rows.arena.deinit();
    }

    pub fn next(rows: Rows) !bool {
        const rc = c.sqlite3_step(rows.stmt);
        if (rc == c.SQLITE_ROW) return true;
        if (rc == c.SQLITE_DONE) return false;
        try check(rc, rows.workspace);
        return error.storage_unavailable;
    }

    pub fn int(rows: Rows, i: c_int) i64 {
        return c.sqlite3_column_int64(rows.stmt, i);
    }

    pub fn isNull(rows: Rows, i: c_int) bool {
        return c.sqlite3_column_type(rows.stmt, i) == c.SQLITE_NULL;
    }

    pub fn text(rows: Rows, i: c_int) Str {
        const ptr = c.sqlite3_column_blob(rows.stmt, i) orelse return "";
        const bytes: [*]const u8 = @ptrCast(ptr);
        return bytes[0..@intCast(c.sqlite3_column_bytes(rows.stmt, i))];
    }

    pub fn copy(rows: Rows, i: c_int) !Str {
        return rows.a.dupe(u8, rows.text(i));
    }
};

pub const Response = struct {
    status: u16 = 200,
    body: Str = "",
    mime: Str = "application/json",
    cache: Str = "private, no-store",
    etag: ?Str = null,
    sha: ?Str = null,
    range: ?Str = null,
};

const Pair = struct { key: Str, value: Str };

pub const Request = struct {
    a: Allocator,
    db: Db,
    now: i64,
    method: std.http.Method,
    path: []const Str = &.{},
    actor: Str = "",
    repos: ?[]const Str = null,
    body: Str = "",
    headers: []const std.http.Header = &.{},
    params: []const Pair = &.{},
    details: Value = .{ .object = .empty },

    pub fn header(r: *const Request, key: Str) ?Str {
        for (r.headers) |h| if (std.ascii.eqlIgnoreCase(key, h.name)) return h.value;
        return null;
    }

    pub fn query(r: *const Request, key: Str) ?Str {
        for (r.params) |pair| if (eq(key, pair.key)) return pair.value;
        return null;
    }

    pub fn permits(r: *const Request, project: Str) bool {
        const list = r.repos orelse return true;
        for (list) |repo| if (eq(project, repo)) return true;
        return false;
    }

    pub fn json(r: *const Request, status: u16, value: anytype) !Response {
        return .{ .status = status, .body = try std.json.Stringify.valueAlloc(r.a, value, .{}) };
    }

    pub fn parse(r: *const Request) !Value {
        return std.json.parseFromSliceLeaky(Value, r.a, r.body, .{}) catch return error.invalid_request;
    }

    pub fn detail(r: *Request, values: anytype) !void {
        const bytes = try std.json.Stringify.valueAlloc(r.a, values, .{});
        r.details = try std.json.parseFromSliceLeaky(Value, r.a, bytes, .{});
    }

    pub fn target(r: *Request, url: Str) !void {
        const q = std.mem.findScalar(u8, url, '?') orelse url.len;
        if (q == 0 or url[0] != '/') return error.invalid_request;
        var paths: std.ArrayList(Str) = .empty;
        var parts = std.mem.splitScalar(u8, url[1..q], '/');
        while (parts.next()) |p| {
            const part = unescape(r.a, p, false) catch |err| {
                r.path = paths.items;
                return err;
            };
            try paths.append(r.a, part);
        }
        r.path = paths.items;
        if (q == url.len) return;
        var params: std.ArrayList(Pair) = .empty;
        var pairs = std.mem.splitScalar(u8, url[q + 1 ..], '&');
        while (pairs.next()) |p| {
            var it = std.mem.splitScalar(u8, p, '=');
            const key = it.next().?;
            try params.append(r.a, .{
                .key = try unescape(r.a, key, true),
                .value = try unescape(r.a, it.rest(), true),
            });
        }
        r.params = params.items;
    }
};

fn unescape(a: Allocator, str: Str, plus: bool) !Str {
    const out = try a.alloc(u8, str.len);
    var len: usize = 0;
    var i: usize = 0;
    while (i < str.len) : (i += 1) {
        if (str[i] == '%') {
            if (i + 2 >= str.len) return error.invalid_request;
            _ = std.fmt.hexToBytes(out[len..][0..1], str[i + 1 .. i + 3]) catch return error.invalid_request;
            i += 2;
        } else out[len] = if (plus and str[i] == '+') ' ' else str[i];
        if (out[len] == 0) return error.invalid_request;
        len += 1;
    }
    if (!std.unicode.utf8ValidateSlice(out[0..len])) return error.invalid_request;
    return out[0..len];
}

test "bound parameters, rollback and literal names" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const db = try Db.open(arena.allocator(), ":memory:");
    defer db.deinit();
    try db.exec("CREATE TABLE test(k TEXT, v BLOB); BEGIN IMMEDIATE;");
    try db.run("INSERT INTO test VALUES(?, ?)", .{ "a_b%'", Blob{ .data = "ok\x00" } });
    try std.testing.expectEqualStrings("ok\x00", (try db.one("SELECT v FROM test WHERE k=?", .{"a_b%'"})).?);
    try db.exec("ROLLBACK");
    try std.testing.expect(!try db.exists("SELECT 1 FROM test", .{}));
}
