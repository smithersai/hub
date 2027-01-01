//! Read-only view of a local Git repository. Every read names a committed
//! object, never a working-tree file, so a symlink cannot lead out of the
//! repository. Allocations belong to the caller's request arena.
const std = @import("std");
const h = @import("common.zig");
const Str = h.Str;
const eq = h.eq;

const text_max = 1 << 20;
const list_max = 4 << 20;
const log_max = 8 << 20;
const message_max = 64 << 10;
const read_seconds = 20;
const exec_seconds = 120;

pub const Entry = struct { name: Str, kind: Str, size: ?i64, message: ?Str = null, created: ?i64 = null };
pub const Commit = struct { head: Str, message: Str, author: Str, created: i64 };

pub const View = struct {
    owner: Str,
    repo: Str,
    /// Empty when HEAD is detached.
    branch: Str = "",
    branches: []const Str = &.{},
    /// Parallel to branches. Keep the observed tip and name together. Only
    /// branch names and the selected head leave the process.
    heads: []const Str = &.{},
    truncated: bool = false,
    /// Empty when the branch has no commit yet.
    head: Str = "",
    message: Str = "",
    author: Str = "",
    created: i64 = 0,
    /// What `path` names: dir, file or link. A file or link is its own only entry.
    kind: Str = "dir",
    entries: []const Entry = &.{},
    /// Null for a directory, a binary file or a file over 1 MiB. A link holds its target.
    content: ?Str = null,
    readme: ?Str = null,
    /// The newest 50 commits. Each message is a first line only.
    history: []const Commit = &.{},
};

const Item = struct { entry: Entry, oid: Str, submodule: bool };

/// Read the refs once for both the branch chooser and the content meter.
/// Size inspection doesn't need a file, history or a working-tree scan.
pub fn tips(a: h.Allocator, io: std.Io, top: Str, branch: Str) !View {
    var view: View = .{ .owner = "", .repo = "" };
    const out = try read(a, io, top, &.{ "for-each-ref", "--count=1001", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads/" }, list_max);
    var branches: std.ArrayList(Str) = .empty;
    var heads: std.ArrayList(Str) = .empty;
    var rows = std.mem.tokenizeScalar(u8, out, '\n');
    const current = try currentBranch(a, io, top);
    view.branch = if (branch.len != 0) branch else current orelse "";
    while (rows.next()) |row| {
        if (heads.items.len == 1000) {
            view.truncated = true;
            break;
        }
        const space = std.mem.findScalar(u8, row, ' ') orelse return error.git_failed;
        const name = row[space + 1 ..];
        const head = row[0..space];
        if (!isHash(head)) return error.git_failed;
        if (eq(name, view.branch)) view.head = head;
        // A lossy branch name cannot safely identify an overlay.
        if (!std.unicode.utf8ValidateSlice(name)) view.truncated = true;
        try branches.append(a, try text(a, name));
        try heads.append(a, head);
    }
    view.branches = branches.items;
    view.heads = heads.items;
    if (view.branch.len == 0) {
        view.head = line(try read(a, io, top, &.{ "rev-parse", "--verify", "HEAD^{commit}" }, 256));
    } else if (view.head.len == 0) {
        if (view.truncated) view.head = try branchHead(a, io, top, view.branch) orelse "";
        // Only the checked-out branch may exist without a commit.
        if (view.head.len == 0 and (current == null or !eq(view.branch, current.?))) return error.branch_not_found;
    }
    if (view.head.len != 0 and !isHash(view.head)) return error.git_failed;
    return view;
}

pub fn inspect(a: h.Allocator, io: std.Io, repo: Str, branch: Str, path: Str) !View {
    if ((branch.len != 0 and !validBranch(branch)) or !validPath(path)) return error.invalid_request;
    const top = try root(a, io, repo);
    var view = try tips(a, io, top, branch);
    var names = std.mem.splitBackwardsScalar(u8, top, '/');
    const base = names.first();
    const parent = names.next() orelse "";
    const url = try attempt(a, io, top, &.{ "config", "--get", "remote.origin.url" }, 8192);
    view.owner = try text(a, remoteOwner(url orelse "") orelse parent);
    view.repo = try text(a, base);
    if (view.head.len == 0) {
        if (path.len != 0) return error.object_not_found;
        return view;
    }

    const history = try commits(a, io, top, view.head);
    if (history.len == 0) return error.git_failed;
    view.message = history[0].message;
    view.author = history[0].author;
    view.created = history[0].created;
    for (history) |*commit| {
        const end = std.mem.findScalar(u8, commit.message, '\n') orelse commit.message.len;
        commit.message = commit.message[0..end];
    }
    view.history = history;

    var tree = view.head;
    if (path.len != 0) {
        const found = try list(a, io, top, view.head, path);
        if (found.len != 1 or !eq(found[0].entry.name, path)) return error.object_not_found;
        const item = found[0];
        view.kind = item.entry.kind;
        if (item.submodule) return view;
        if (!eq(item.entry.kind, "dir")) {
            var parts = std.mem.splitBackwardsScalar(u8, path, '/');
            const entries = try a.alloc(Entry, 1);
            entries[0] = .{ .name = parts.first(), .kind = item.entry.kind, .size = item.entry.size };
            view.entries = entries;
            view.content = try readText(a, io, top, item);
            return view;
        }
        tree = item.oid;
    }

    const items = try list(a, io, top, tree, "");
    const entries = try a.alloc(Entry, items.len);
    for (items, entries) |item, *entry| entry.* = item.entry;
    try annotate(a, io, top, view.head, path, entries);
    view.entries = entries;
    if (findReadme(items)) |item| view.readme = readText(a, io, top, item) catch |err| switch (err) {
        error.object_not_found => null,
        else => return err,
    };
    return view;
}

/// One bounded history walk per visible directory. A file that has not changed
/// in this window has no annotation. The tree is still useful without history.
fn annotate(a: h.Allocator, io: std.Io, top: Str, head: Str, path: Str, entries: []Entry) !void {
    if (entries.len == 0 or entries.len > 4096) return;
    const args = [_]Str{ "log", "--max-count=200", "--no-show-signature", "--encoding=UTF-8", "-z", "--name-only", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--format=%x00%ct%x00%s", head, "--", path };
    const result = read(a, io, top, args[0..if (path.len == 0) args.len - 1 else args.len], list_max) catch |e| switch (e) {
        error.git_failed, error.busy, error.object_too_large => return,
        else => return e,
    };
    var by_name: std.StringHashMapUnmanaged(*Entry) = .empty;
    for (entries) |*entry| try by_name.put(a, entry.name, entry);
    var it = std.mem.splitScalar(u8, result, 0);
    var created: i64 = 0;
    var message: Str = "";
    var first = false;
    while (it.next()) |field| {
        if (field.len == 0) {
            created = std.fmt.parseInt(i64, it.next() orelse break, 10) catch break;
            message = it.next() orelse break;
            first = true;
            continue;
        }
        var file = if (first and field[0] == '\n') field[1..] else field;
        first = false;
        if (path.len > 0) {
            if (!std.mem.startsWith(u8, file, path) or file.len <= path.len or file[path.len] != '/') continue;
            file = file[path.len + 1 ..];
        }
        const name = file[0 .. std.mem.findScalar(u8, file, '/') orelse file.len];
        const entry = by_name.get(name) orelse continue;
        if (entry.created != null or !std.unicode.utf8ValidateSlice(message)) continue;
        var end = @min(message.len, 256);
        while (end > 0 and end < message.len and message[end] & 0xc0 == 0x80) end -= 1;
        entry.message = message[0..end];
        entry.created = created;
    }
}
/// Returns the canonical work-tree root. A subdirectory, a bare repository and
/// a plain directory inside another repository are all refused.
pub fn root(a: h.Allocator, io: std.Io, repo: Str) !Str {
    const out = try attempt(a, io, repo, &.{ "rev-parse", "--is-inside-work-tree", "--show-prefix", "--show-toplevel" }, 16384) orelse return error.project_not_found;
    const lead = "true\n\n"; // Inside a work tree, with an empty prefix.
    if (!std.mem.startsWith(u8, out, lead ++ "/") or out[out.len - 1] != '\n') return error.project_not_found;
    return out[lead.len .. out.len - 1];
}

/// Returns one commit's patch against its first parent. `head` must be a full
/// hash that a local branch or HEAD reaches. A patch over 1 MiB becomes a file summary.
pub fn diff(a: h.Allocator, io: std.Io, repo: Str, head: Str) !Str {
    if (!isHash(head)) return error.invalid_request;
    const top = try root(a, io, repo);
    const spec = try std.mem.concat(a, u8, &.{ head, "^{commit}" });
    const found = try attempt(a, io, top, &.{ "rev-parse", "--verify", "--quiet", spec }, 256) orelse return error.object_not_found;
    if (!eq(line(found), head)) return error.object_not_found;
    // This prints the commit unless a branch or HEAD reaches it. An unborn HEAD counts as missing.
    const stray = try read(a, io, top, &.{ "rev-list", "--max-count=1", "--ignore-missing", head, "--not", "--branches", "HEAD", "--" }, 256);
    if (stray.len != 0) return error.object_not_found;

    const patch = show(a, io, top, head, "--patch") catch |err| switch (err) {
        error.object_too_large => {
            const summary = try show(a, io, top, head, "--stat=120,80,500");
            return std.mem.concat(a, u8, &.{ "Patch exceeds 1 MiB. File summary:\n", try text(a, summary) });
        },
        else => return err,
    };
    return text(a, patch);
}

fn show(a: h.Allocator, io: std.Io, top: Str, head: Str, format: Str) !Str {
    return read(a, io, top, &.{
        "show",                       "--format=",       format,
        "--diff-merges=first-parent", "--no-ext-diff",   "--no-textconv",
        "--no-show-signature",        "--no-color",      "--submodule=short",
        "--src-prefix=a/",            "--dst-prefix=b/", head,
        "--",
    }, text_max);
}

/// Runs `git -C repo args...` without a shell and returns stdout. The caller
/// chooses the arguments, so they must never come unchecked from a request.
/// Repository hooks, filters and explicit network commands work as usual.
pub fn exec(a: h.Allocator, io: std.Io, repo: Str, args: []const Str, limit: usize) !Str {
    return try run(a, io, repo, args, limit, false, exec_seconds * 1000) orelse error.git_failed;
}

pub fn listSizes(a: h.Allocator, io: std.Io, repo: Str, head: Str, limit: usize, ms: i64) !Str {
    if (!isHash(head)) return error.invalid_request;
    return try run(a, io, repo, &.{ "ls-tree", "-r", "-l", "-z", "--full-tree", head }, limit, true, ms) orelse error.git_failed;
}

fn read(a: h.Allocator, io: std.Io, repo: Str, args: []const Str, limit: usize) !Str {
    return try attempt(a, io, repo, args, limit) orelse error.git_failed;
}

/// Returns null when Git exits with a failure.
fn attempt(a: h.Allocator, io: std.Io, repo: Str, args: []const Str, limit: usize) !?Str {
    return run(a, io, repo, args, limit, true, read_seconds * 1000);
}

extern "c" fn getenv(name: [*:0]const u8) ?[*:0]const u8;

/// Read the pinned tree and raw blobs, never the worktree or Git's export filters.
/// The run owns the deadline. One batch reader serves every blob, one request
/// at a time, so a full pipe cannot block both sides of the exchange.
pub fn snapshotTar(a: h.Allocator, io: std.Io, repo: Str, head: Str, limit: usize) !Str {
    if (!isHash(head)) return error.invalid_request;
    const tree = try read(a, io, repo, &.{ "ls-tree", "-r", "-t", "-z", "--full-tree", head }, limit);
    const cmd = try command(a, repo, &.{ "cat-file", "--batch" }, true);
    var child = try std.process.spawn(io, .{
        .argv = cmd.argv,
        .environ_map = &cmd.env,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .ignore,
    });
    defer child.kill(io);
    var buffer: [8192]u8 = undefined;
    var out = child.stdout.?.readerStreaming(io, &buffer);
    var dest = std.Io.Writer.fixed(try a.alloc(u8, limit));
    var tar: std.tar.Writer = .{ .underlying_writer = &dest };
    var entries = std.mem.tokenizeScalar(u8, tree, 0);
    while (entries.next()) |entry| {
        const tab = std.mem.findScalar(u8, entry, '\t') orelse return error.git_failed;
        const path = entry[tab + 1 ..];
        if (path.len == 0 or !validPath(path)) return error.unsupported_path;
        var meta = std.mem.tokenizeScalar(u8, entry[0..tab], ' ');
        const mode = meta.next() orelse return error.git_failed;
        const kind = meta.next() orelse return error.git_failed;
        const oid = meta.next() orelse return error.git_failed;
        if (meta.next() != null or !isHash(oid) or oid.len != head.len) return error.git_failed;
        // Keep gitlinks as empty directories. Never populate submodules.
        if ((eq(mode, "040000") and eq(kind, "tree")) or (eq(mode, "160000") and eq(kind, "commit"))) {
            try tar.writeDir(path, .{ .mode = 0o755 });
            continue;
        }
        if (!eq(kind, "blob") or !(eq(mode, "100644") or eq(mode, "100755") or eq(mode, "120000"))) return error.git_failed;

        var request: [65]u8 = undefined;
        try child.stdin.?.writeStreamingAll(io, try std.fmt.bufPrint(&request, "{s}\n", .{oid}));
        const reader = &out.interface;
        const header = try reader.takeDelimiterInclusive('\n');
        var fields = std.mem.splitScalar(u8, header[0 .. header.len - 1], ' ');
        if (!eq(fields.next() orelse "", oid) or !eq(fields.next() orelse "", "blob")) return error.git_failed;
        const size = try std.fmt.parseUnsigned(usize, fields.next() orelse return error.git_failed, 10);
        if (fields.next() != null) return error.git_failed;
        if (eq(mode, "120000")) {
            if (size == 0 or size > 4096) return error.unsupported_path;
            const target = try reader.take(size);
            if (std.mem.findScalar(u8, target, 0) != null) return error.unsupported_path;
            try tar.writeLink(path, target, .{});
        } else {
            // Reserve the header and two end blocks. The fixed writer also
            // bounds padding, directory entries and long-name extensions.
            if (size > limit - dest.end -| 3 * 512) return error.object_too_large;
            try tar.writeFileStream(path, size, reader, .{ .mode = if (eq(mode, "100755")) 0o755 else 0o644 });
        }
        if (try reader.takeByte() != '\n') return error.git_failed;
    }
    child.stdin.?.close(io);
    child.stdin = null;
    switch (try child.wait(io)) {
        .exited => |code| if (code != 0) return error.git_failed,
        else => return error.git_failed,
    }
    try tar.finishPedantically();
    return dest.buffered();
}

const Command = struct { argv: []const Str, env: std.process.Environ.Map };

fn command(a: h.Allocator, repo: Str, args: []const Str, reader: bool) !Command {
    if (repo.len == 0 or repo.len > 4096 or repo[0] != '/' or args.len == 0) return error.invalid_request;
    if (std.mem.findScalar(u8, repo, 0) != null) return error.invalid_request;
    for (args) |arg| if (std.mem.findScalar(u8, arg, 0) != null) return error.invalid_request;

    var argv: std.ArrayList(Str) = .empty;
    try argv.appendSlice(a, &.{ "git", "-C", repo, "--no-pager" });
    if (reader) try argv.appendSlice(a, &.{ "--no-replace-objects", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "log.showRoot=true" });
    try argv.appendSlice(a, args);

    // An inherited GIT_DIR or GIT_CONFIG_* could select another repository.
    var env = std.process.Environ.Map.init(a);
    for ([_][:0]const u8{ "HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK", "DEVELOPER_DIR" }) |name| {
        if (getenv(name.ptr)) |value| try env.put(name, std.mem.span(value));
    }
    try env.put("LC_ALL", "C");
    try env.put("GIT_TERMINAL_PROMPT", "0");
    try env.put("GIT_OPTIONAL_LOCKS", "0");
    try env.put("GIT_NO_LAZY_FETCH", "1");
    // Older Git ignores GIT_NO_LAZY_FETCH. An empty list denies every transport.
    if (reader) try env.put("GIT_ALLOW_PROTOCOL", "");

    return .{ .argv = argv.items, .env = env };
}

fn run(a: h.Allocator, io: std.Io, repo: Str, args: []const Str, limit: usize, reader: bool, ms: i64) !?Str {
    const cmd = try command(a, repo, args, reader);
    const result = std.process.run(a, io, .{
        .argv = cmd.argv,
        .environ_map = &cmd.env,
        .stdout_limit = .limited(limit),
        .stderr_limit = .limited(64 << 10),
        .timeout = .{ .duration = .{ .raw = .fromMilliseconds(ms), .clock = .awake } },
    }) catch |err| switch (err) {
        error.StreamTooLong => return error.object_too_large,
        error.Timeout => return error.busy,
        else => return err,
    };
    return switch (result.term) {
        .exited => |code| if (code == 0) result.stdout else null,
        else => error.git_failed,
    };
}

fn currentBranch(a: h.Allocator, io: std.Io, top: Str) !?Str {
    const ref = line(try attempt(a, io, top, &.{ "symbolic-ref", "--quiet", "HEAD" }, 4096) orelse return null);
    const prefix = "refs/heads/";
    return if (std.mem.startsWith(u8, ref, prefix)) ref[prefix.len..] else null;
}

/// for-each-ref reports the stored name. rev-parse would also accept revision
/// syntax, and on macOS a name in the wrong case.
fn branchHead(a: h.Allocator, io: std.Io, top: Str, branch: Str) !?Str {
    const ref = try std.mem.concat(a, u8, &.{ "refs/heads/", branch });
    const out = line(try read(a, io, top, &.{ "for-each-ref", "--count=1", "--format=%(objectname) %(refname)", ref }, 8192));
    const space = std.mem.findScalar(u8, out, ' ') orelse return null;
    return if (eq(out[space + 1 ..], ref)) out[0..space] else null;
}

fn commits(a: h.Allocator, io: std.Io, top: Str, head: Str) ![]Commit {
    const out = try read(a, io, top, &.{ "log", "-z", "--max-count=50", "--no-show-signature", "--encoding=UTF-8", "--format=%H%x00%an%x00%ct%x00%B", head, "--" }, log_max);
    var result: std.ArrayList(Commit) = .empty;
    var fields = std.mem.splitScalar(u8, out, 0);
    while (fields.next()) |hash| {
        if (hash.len == 0) break;
        const author = fields.next() orelse return error.git_failed;
        const created = fields.next() orelse return error.git_failed;
        const message = std.mem.trimEnd(u8, fields.next() orelse return error.git_failed, "\n");
        try result.append(a, .{
            .head = hash,
            .author = try text(a, author),
            .created = std.fmt.parseInt(i64, created, 10) catch return error.git_failed,
            .message = try text(a, message[0..@min(message.len, message_max)]),
        });
    }
    return result.items;
}

/// Lists a tree, or finds the single entry at a nonempty path.
fn list(a: h.Allocator, io: std.Io, top: Str, tree: Str, path: Str) ![]Item {
    // A partial clone may lack the blobs that -l measures. Retry without sizes.
    for ([_]Str{ "-l", "-z" }) |flag| {
        const args = [_]Str{ "ls-tree", "-z", "--full-tree", flag, "--", tree, path };
        const end: usize = if (path.len == 0) args.len - 1 else args.len;
        if (try attempt(a, io, top, args[0..end], list_max)) |out| return parseTree(a, out);
    }
    return error.git_failed;
}

fn parseTree(a: h.Allocator, out: Str) ![]Item {
    var items: std.ArrayList(Item) = .empty;
    var records = std.mem.tokenizeScalar(u8, out, 0);
    while (records.next()) |record| {
        const tab = std.mem.findScalar(u8, record, '\t') orelse return error.git_failed;
        var meta = std.mem.tokenizeScalar(u8, record[0..tab], ' ');
        const mode = meta.next() orelse return error.git_failed;
        _ = meta.next() orelse return error.git_failed;
        const oid = meta.next() orelse return error.git_failed;
        const submodule = eq(mode, "160000");
        const kind: Str = if (submodule or eq(mode, "040000")) "dir" else if (eq(mode, "120000")) "link" else "file";
        try items.append(a, .{
            .entry = .{
                .name = try text(a, record[tab + 1 ..]),
                .kind = kind,
                .size = std.fmt.parseInt(i64, meta.next() orelse "-", 10) catch null,
            },
            .oid = oid,
            .submodule = submodule,
        });
    }
    return items.items;
}

fn readText(a: h.Allocator, io: std.Io, top: Str, item: Item) !?Str {
    if ((item.entry.size orelse 0) > text_max) return null;
    const out = attempt(a, io, top, &.{ "cat-file", "blob", item.oid }, text_max + 1) catch |err| switch (err) {
        error.object_too_large => return null,
        else => return err,
    };
    const bytes = out orelse return error.object_not_found;
    if (std.mem.findScalar(u8, bytes, 0) != null or !std.unicode.utf8ValidateSlice(bytes)) return null;
    return bytes;
}

fn findReadme(items: []const Item) ?Item {
    for ([_]Str{ "readme.md", "readme.markdown", "readme.txt", "readme" }) |name| {
        for (items) |item| if (eq(item.entry.kind, "file") and std.ascii.eqlIgnoreCase(item.entry.name, name)) return item;
    }
    return null;
}

/// The owner in a remote URL. Never returns the part that can hold credentials.
fn remoteOwner(remote: Str) ?Str {
    const url = line(remote);
    const path = if (std.mem.find(u8, url, "://")) |i| blk: {
        const rest = url[i + 3 ..];
        break :blk rest[(std.mem.findScalar(u8, rest, '/') orelse return null)..];
    } else url[(std.mem.findScalar(u8, url, ':') orelse return null) + 1 ..];
    var parts = std.mem.splitBackwardsScalar(u8, std.mem.trimEnd(u8, path, "/"), '/');
    _ = parts.first();
    const owner = parts.next() orelse return null;
    for (owner) |b| if (!std.ascii.isAlphanumeric(b) and std.mem.findScalar(u8, "-_.", b) == null) return null;
    return if (owner.len == 0) null else owner;
}

fn line(out: Str) Str {
    return std.mem.trimEnd(u8, out, "\n");
}

/// JSON strings need UTF-8. Git names and messages can hold any bytes.
fn text(a: h.Allocator, bytes: Str) !Str {
    if (std.unicode.utf8ValidateSlice(bytes)) return bytes;
    return std.fmt.allocPrint(a, "{f}", .{std.unicode.fmtUtf8(bytes)});
}

fn isHash(str: Str) bool {
    if (str.len != 40 and str.len != 64) return false;
    for (str) |b| if (std.mem.findScalar(u8, "0123456789abcdef", b) == null) return false;
    return true;
}

fn validBranch(name: Str) bool {
    if (name.len == 0 or name.len > 1024 or name[0] == '-' or name[name.len - 1] == '.') return false;
    if (!std.unicode.utf8ValidateSlice(name)) return false;
    for (name) |b| if (b <= ' ' or b == 127 or std.mem.findScalar(u8, "~^:?*[\\", b) != null) return false;
    if (std.mem.find(u8, name, "..") != null or std.mem.find(u8, name, "@{") != null) return false;
    var parts = std.mem.splitScalar(u8, name, '/');
    while (parts.next()) |part| if (part.len == 0 or part[0] == '.' or std.mem.endsWith(u8, part, ".lock")) return false;
    return true;
}

fn validPath(path: Str) bool {
    if (path.len == 0) return true;
    if (path.len > 4096 or std.mem.findScalar(u8, path, 0) != null) return false;
    var parts = std.mem.splitScalar(u8, path, '/');
    while (parts.next()) |part| if (part.len == 0 or eq(part, ".") or eq(part, "..")) return false;
    return true;
}

const t = std.testing;

fn testCommit(a: h.Allocator, repo: Str, args: []const Str) !Str {
    const config = [_]Str{ "-c", "user.name=Ada", "-c", "user.email=ada@example.org", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null" };
    return exec(a, t.io, repo, try std.mem.concat(a, Str, &.{ &config, args }), 4096);
}

test "unit: branch, path and remote validation" {
    for ([_]Str{ "main", "feature/a-b", "é" }) |name| try t.expect(validBranch(name));
    for ([_]Str{ "", "-x", "a..b", "a@{1}", "a:b", "a^", "a b", "/a", "a/", "a//b", ".a", "a/.b", "a.lock", "a*" }) |name| try t.expect(!validBranch(name));
    for ([_]Str{ "", "a", "a/b", ":(glob)x", "-x" }) |path| try t.expect(validPath(path));
    for ([_]Str{ "/etc", "../a", "a/../b", "a/", "./a", "a\x00b" }) |path| try t.expect(!validPath(path));
    try t.expectEqualStrings("acme", remoteOwner("git@example.org:acme/hub.git\n").?);
    try t.expectEqualStrings("acme", remoteOwner("https://user:token@example.org/acme/hub").?);
    try t.expect(remoteOwner("https://user:token@example.org/hub") == null);
    try t.expect(remoteOwner("") == null);
}

test "reads a fresh repository, then its commits" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const io = t.io;
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const relative = try std.fmt.allocPrint(a, ".zig-cache/tmp/{s}/repo", .{&tmp.sub_path});
    const made = try std.process.run(a, io, .{ .argv = &.{ "git", "init", "-q", "-b", "main", relative } });
    try t.expect(made.term == .exited and made.term.exited == 0);
    const top = try std.process.run(a, io, .{ .argv = &.{ "git", "-C", relative, "rev-parse", "--show-toplevel" } });
    const repo = line(top.stdout);

    try t.expectEqualStrings(repo, try root(a, io, repo));
    const fresh = try inspect(a, io, repo, "", "");
    try t.expectEqualStrings("main", fresh.branch);
    try t.expectEqualStrings("repo", fresh.repo);
    try t.expectEqualStrings("", fresh.head);
    try t.expectError(error.branch_not_found, inspect(a, io, repo, "other", ""));

    try tmp.dir.createDirPath(io, "repo/docs");
    try tmp.dir.writeFile(io, .{ .sub_path = "repo/README.md", .data = "# Hello\n" });
    try tmp.dir.writeFile(io, .{ .sub_path = "repo/docs/a.txt", .data = "text\n" });
    try tmp.dir.writeFile(io, .{ .sub_path = "repo/binary", .data = "a\x00b" });
    try tmp.dir.writeFile(io, .{ .sub_path = "repo/target", .data = "/etc/passwd" });
    _ = try exec(a, io, repo, &.{ "add", "-f", "README.md", "docs", "binary" }, 4096);
    const target = line(try exec(a, io, repo, &.{ "hash-object", "-w", "target" }, 4096));
    const link = try std.mem.concat(a, u8, &.{ "120000,", target, ",link" });
    _ = try exec(a, io, repo, &.{ "update-index", "--add", "--cacheinfo", link }, 4096);
    _ = try testCommit(a, repo, &.{ "commit", "-q", "-m", "First\n\nBody" });

    const view = try inspect(a, io, repo, "main", "");
    try t.expectEqualStrings("First\n\nBody", view.message);
    try t.expectEqualStrings("First", view.history[0].message);
    try t.expectEqualStrings("Ada", view.author);
    try t.expectEqualStrings("# Hello\n", view.readme.?);
    try t.expectEqual(@as(usize, 4), view.entries.len);
    try t.expectEqualStrings("main", view.branches[0]);
    try t.expectEqualStrings("text\n", (try inspect(a, io, repo, "", "docs/a.txt")).content.?);
    try t.expectEqualStrings("a.txt", (try inspect(a, io, repo, "", "docs")).entries[0].name);
    try t.expect((try inspect(a, io, repo, "", "binary")).content == null);
    const linked = try inspect(a, io, repo, "", "link");
    try t.expectEqualStrings("link", linked.kind);
    try t.expectEqualStrings("/etc/passwd", linked.content.?);
    for ([_]Str{ "target", "link/x", "README.md/x", "docs/none" }) |path| try t.expectError(error.object_not_found, inspect(a, io, repo, "", path));
    try t.expectError(error.invalid_request, inspect(a, io, repo, "", "../x"));
    try t.expectError(error.project_not_found, root(a, io, try std.mem.concat(a, u8, &.{ repo, "/docs" })));
    try t.expectError(error.invalid_request, root(a, io, relative));
    try t.expect(std.mem.find(u8, try diff(a, io, repo, view.head), "+# Hello") != null);

    const loose = line(try testCommit(a, repo, &.{ "commit-tree", "HEAD^{tree}", "-m", "loose" }));
    try t.expectError(error.object_not_found, diff(a, io, repo, loose));
    try t.expectError(error.invalid_request, diff(a, io, repo, "HEAD"));

    const big = try a.alloc(u8, text_max + 1);
    @memset(big, 'a');
    try tmp.dir.writeFile(io, .{ .sub_path = "repo/big", .data = big });
    _ = try exec(a, io, repo, &.{ "add", "-f", "big" }, 4096);
    _ = try testCommit(a, repo, &.{ "commit", "-q", "-m", "Second" });
    const large = try inspect(a, io, repo, "", "big");
    try t.expect(large.content == null);
    try t.expectEqual(@as(?i64, text_max + 1), large.entries[0].size);
    try t.expect(std.mem.startsWith(u8, try diff(a, io, repo, large.head), "Patch exceeds"));

    _ = try exec(a, io, repo, &.{ "checkout", "-q", "--detach", view.head }, 4096);
    const detached = try inspect(a, io, repo, "", "");
    try t.expectEqualStrings("", detached.branch);
    try t.expectEqualStrings(view.head, detached.head);
    try t.expectEqual(@as(usize, 2), (try inspect(a, io, repo, "main", "")).history.len);
}

test "unit: NUL-delimited trees keep exact filenames, modes, sizes and object IDs" {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const oid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const long = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const items = try parseTree(a, "100755 blob " ++ oid ++ "     0\té\t 🌱\n \x00" ++
        "120000 blob " ++ long ++ "  42\tlink\x00" ++
        "160000 commit " ++ oid ++ " -\tsub\x00" ++
        "040000 tree " ++ long ++ "  -\tSrc\x00");
    try t.expectEqual(4, items.len);
    const names = [_]Str{ "é\t 🌱\n ", "link", "sub", "Src" };
    const kinds = [_]Str{ "file", "link", "dir", "dir" };
    const sizes = [_]?i64{ 0, 42, null, null };
    for (items, 0..) |item, i| {
        try t.expectEqualStrings(names[i], item.entry.name);
        try t.expectEqualStrings(kinds[i], item.entry.kind);
        try t.expectEqual(sizes[i], item.entry.size);
        try t.expectEqualStrings(if (i % 2 == 0) oid else long, item.oid);
        try t.expectEqual(i == 2, item.submodule);
    }
    for ([_]Str{ "missing-tab\x00", "\tpath\x00", "100755 blob\tno-id\x00" }) |bad|
        try t.expectError(error.git_failed, parseTree(a, bad));
}
