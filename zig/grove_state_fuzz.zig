//! Runs histories of shared UI and discussion actions against a model of the
//! visible state. The model never reads the database. Whether a text is valid is
//! written by hand beside the text, so it does not repeat the checks under test.
//! A failure is reduced to a short history that can be pasted into `regressions`.
const std = @import("std");
const h = @import("common.zig");
const state = @import("grove_state.zig");
const t = std.testing;
const Str = h.Str;

const title_limit = 256;
const message_limit = 64 << 10;
const file_limit = 1 << 20;
const number_limit = std.math.maxInt(i32);
const filler: [file_limit + 1]u8 = @splat('x');

const Kind = enum { tab, branch, open, select, search, scroll, dialog, draft, issue, comment, toggle, chat, refresh, edit, discard, owner_only, unknown };
const Who = enum { owner, agent, other_agent };
/// `rollback` undoes a valid action, as when Git fails after the state changed.
/// The faults after it replace one field of the request.
const Fault = enum { none, rollback, at_limit, missing, wrong_type, malformed, oversized };

/// `a` and `b` choose values from the tables below. `field` chooses the field that a fault replaces.
const Step = struct {
    kind: Kind,
    who: Who = .owner,
    fault: Fault = .none,
    field: u8 = 0,
    a: u8 = 0,
    b: u8 = 0,

    fn decode(kind: u8, who: u8, fault: u8, field: u8, a: u8, b: u8) Step {
        var step: Step = .{
            .kind = kinds[kind % kinds.len],
            .who = callers[who % callers.len],
            .fault = faults[fault % faults.len],
            .field = field,
            .a = a,
            .b = b,
        };
        // Storing the longest body in every step is slow. The limits test covers it.
        const count = fieldCount(step.kind);
        const has_body = switch (step.kind) {
            .draft, .issue, .comment, .chat, .edit => true,
            else => false,
        };
        if (has_body and step.fault == .at_limit and field % count == count - 1) step.fault = .none;
        return step;
    }
};

// Repeated entries make those choices more likely.
const kinds = [_]Kind{ .tab, .branch, .open, .select, .search, .scroll, .dialog, .dialog, .draft, .draft, .draft, .issue, .issue, .comment, .comment, .toggle, .chat, .chat, .refresh, .edit, .discard, .owner_only, .unknown };
const callers = [_]Who{ .owner, .owner, .agent, .other_agent };
const faults = [_]Fault{ .none, .none, .none, .none, .none, .none, .none, .none, .none, .rollback, .rollback, .at_limit, .missing, .wrong_type, .malformed, .oversized };

fn fieldCount(kind: Kind) u8 {
    return switch (kind) {
        .draft, .issue, .comment => 2,
        .edit => 3,
        else => 1,
    };
}

const Text = struct { bytes: Str, filled: bool = true, valid: bool = true };
const none: Text = .{ .bytes = "", .filled = false };

const texts = [_]Text{
    none,
    .{ .bytes = " \n\t", .filled = false },
    .{ .bytes = "one" },
    .{ .bytes = "two" },
    .{ .bytes = "枝 🌿" },
    .{ .bytes = "it's \"100%\" _ \\ ?1; --" },
    .{ .bytes = "a\r\nb" },
    // Only ASCII spaces count as blank.
    .{ .bytes = "\u{a0}" },
};
const paths = [_]Text{
    none,
    .{ .bytes = "README.md" },
    .{ .bytes = "src/main.zig" },
    .{ .bytes = "a b/枝.txt" },
    .{ .bytes = ".hidden/..." },
    .{ .bytes = "src/../x", .valid = false },
    .{ .bytes = "/etc/passwd", .valid = false },
    .{ .bytes = "a//b", .valid = false },
    .{ .bytes = "./a", .valid = false },
    .{ .bytes = "a/", .valid = false },
    .{ .bytes = "..", .valid = false },
};
const branches = [_]Text{
    none,
    .{ .bytes = "main" },
    .{ .bytes = "feature/ui" },
    .{ .bytes = "枝" },
    .{ .bytes = "-x", .valid = false },
    .{ .bytes = "a b", .valid = false },
    .{ .bytes = "a\tb", .valid = false },
    .{ .bytes = "a\x7f", .valid = false },
};
const tabs = [_]Text{
    .{ .bytes = "code" },
    .{ .bytes = "issues" },
    .{ .bytes = "changes" },
    .{ .bytes = "runs" },
    .{ .bytes = "chat" },
    .{ .bytes = "admin", .valid = false },
    .{ .bytes = "", .valid = false },
    .{ .bytes = "Code", .valid = false },
};
const dialogs = [_]Text{
    none,
    .{ .bytes = "edit" },
    .{ .bytes = "new_issue" },
    .{ .bytes = "connect" },
    .{ .bytes = "枝" },
};
/// File text that the caller passes beside the request. Only the edit dialog may use it.
const contents = [_]?Text{
    null,
    .{ .bytes = "file text" },
    none,
    .{ .bytes = "枝\n" },
    .{ .bytes = "nul\x00", .valid = false },
    .{ .bytes = "\xff", .valid = false },
    .{ .bytes = &filler, .valid = false },
};
const scrolls = [_]i64{ 0, 1, 40 };
const owner_actions = [_]Str{ "cancel_pair", "pair", "approve", "revoke" };
const unknown_actions = [_]Str{ "unknown", "", "Tab", "draft " };

/// Indexes past the end of a table repeat the current text. Without them, an
/// agent would rarely submit exactly what the owner has typed.
fn pick(table: []const Text, n: u8, current: Text) Text {
    const i = n % (table.len + 4);
    return if (i < table.len) table[i] else current;
}

fn actorName(who: Who) Str {
    return switch (who) {
        .owner => "You",
        .agent => "Agent: You",
        .other_agent => "Agent: builder",
    };
}

/// One request, with the values the model needs and whether every field is valid.
const Call = struct {
    request: h.Value = .{ .object = .empty },
    content: ?Str = null,
    valid: bool = true,
    fields: u8 = 0,
    id: i64 = 0,
    name: Text = none,
    title: Text = none,
    body: Text = none,

    fn init(a: h.Allocator, s: Step, m: *const Model) !Call {
        var call: Call = .{};
        if (s.kind == .unknown) {
            const i = s.a % (unknown_actions.len + 2);
            if (i < unknown_actions.len) {
                try call.request.object.put(a, "action", .{ .string = unknown_actions[i] });
            } else if (i == unknown_actions.len) {
                call.request = .null;
            }
            return call;
        }
        const action: Str = if (s.kind != .owner_only)
            @tagName(s.kind)
        else if (s.who == .owner)
            "cancel_pair"
        else
            owner_actions[s.a % owner_actions.len];
        try call.request.object.put(a, "action", .{ .string = action });

        const issue: i64 = @intCast(s.a % (m.issues.items.len + 2));
        const path = pick(&paths, s.a, .{ .bytes = m.path, .filled = m.path.len != 0 });
        switch (s.kind) {
            .tab => {
                call.name = try call.putText(a, s, "tab", 16, tabs[s.a % tabs.len], true);
                if (s.fault == .at_limit) call.valid = false;
            },
            .branch => call.name = try call.putText(a, s, "branch", 255, branches[s.a % branches.len], false),
            .open => call.name = try call.putText(a, s, "path", 4096, path, false),
            .search => call.name = try call.putText(a, s, "query", 1024, pick(&texts, s.a, m.body), false),
            .select, .toggle => call.id = try call.putNumber(a, s, "selected", issue),
            .scroll => call.id = try call.putNumber(a, s, "scroll", scrolls[s.a % scrolls.len]),
            .dialog => {
                call.name = try call.putText(a, s, "dialog", 64, dialogs[s.a % dialogs.len], false);
                const editing = h.eq(call.name.bytes, "edit");
                if (contents[s.b % contents.len]) |file| {
                    call.content = file.bytes;
                    if (editing) {
                        call.body = file;
                        call.valid = call.valid and file.valid;
                    }
                } else if (editing) call.valid = false;
            },
            .draft => {
                call.title = try call.putText(a, s, "title", title_limit, pick(&texts, s.a, m.title), false);
                call.body = try call.putText(a, s, "body", file_limit, pick(&texts, s.b, m.body), false);
            },
            .issue => {
                call.title = try call.putText(a, s, "title", title_limit, pick(&texts, s.a, m.title), true);
                call.body = try call.putText(a, s, "body", message_limit, pick(&texts, s.b, m.body), false);
            },
            .comment => {
                call.id = try call.putNumber(a, s, "selected", issue);
                call.body = try call.putText(a, s, "body", message_limit, pick(&texts, s.b, m.body), true);
            },
            .chat => call.body = try call.putText(a, s, "body", message_limit, pick(&texts, s.b, m.body), true),
            .edit => {
                _ = try call.putText(a, s, "path", 4096, path, true);
                _ = try call.putText(a, s, "head", 64, .{ .bytes = "0123abcd" }, false);
                call.body = try call.putText(a, s, "body", file_limit, pick(&texts, s.b, m.body), false);
            },
            .discard => _ = try call.putText(a, s, "path", 4096, path, true),
            .refresh, .owner_only, .unknown => {},
        }
        return call;
    }

    /// The fault for the next field, or none when the step aims at another one.
    fn nextFault(call: *Call, s: Step) Fault {
        defer call.fields += 1;
        return if (s.field % fieldCount(s.kind) == call.fields) s.fault else .none;
    }

    fn putText(call: *Call, a: h.Allocator, s: Step, key: Str, limit: usize, choice: Text, required: bool) !Text {
        const fault = call.nextFault(s);
        const sent: Text = switch (fault) {
            .at_limit => .{ .bytes = filler[0..limit] },
            .oversized => .{ .bytes = filler[0 .. limit + 1] },
            .malformed => .{ .bytes = if (s.b % 2 == 0) "ok\x00" else "\xff", .valid = false },
            else => choice,
        };
        switch (fault) {
            .missing => call.valid = false,
            .wrong_type => {
                call.valid = false;
                try call.request.object.put(a, key, .{ .integer = 1 });
            },
            else => try call.request.object.put(a, key, .{ .string = sent.bytes }),
        }
        if (!sent.valid or sent.bytes.len > limit or (required and !sent.filled)) call.valid = false;
        return sent;
    }

    fn putNumber(call: *Call, a: h.Allocator, s: Step, key: Str, choice: i64) !i64 {
        const fault = call.nextFault(s);
        const sent: i64 = switch (fault) {
            .at_limit => number_limit,
            .oversized => number_limit + 1,
            .malformed => -1,
            else => choice,
        };
        switch (fault) {
            .none, .rollback, .at_limit => {},
            else => call.valid = false,
        }
        switch (fault) {
            .missing => {},
            .wrong_type => try call.request.object.put(a, key, .{ .string = "1" }),
            else => try call.request.object.put(a, key, .{ .integer = sent }),
        }
        return sent;
    }
};

const Model = struct {
    const Issue = struct {
        title: Str,
        body: Str,
        author: Str,
        created: i64,
        open: bool = true,
        comments: std.ArrayList(state.Message) = .empty,
    };

    version: i64 = 1,
    branch: Str = "",
    path: Str = "",
    tab: Str = "code",
    query: Str = "",
    scroll: i64 = 0,
    selected: i64 = 0,
    dialog: Str = "",
    title: Text = none,
    body: Text = none,
    /// Oldest first. An issue's id is its position, counted from one.
    issues: std.ArrayList(Issue) = .empty,
    chat: std.ArrayList(state.Message) = .empty,

    /// The error the action must return, or null when it must succeed. Role comes
    /// before fields, and fields come before missing issues.
    fn refusal(m: *const Model, s: Step, call: Call) ?anyerror {
        if (s.kind == .unknown) return error.invalid_request;
        if (s.kind == .owner_only and s.who != .owner) return error.account_forbidden;
        if (!call.valid) return error.invalid_request;
        const needs_issue = switch (s.kind) {
            .comment, .toggle => true,
            .select => call.id != 0,
            else => false,
        };
        const count: i64 = @intCast(m.issues.items.len);
        if (needs_issue and (call.id < 1 or call.id > count)) return error.object_not_found;
        return null;
    }

    fn accept(m: *Model, a: h.Allocator, s: Step, call: Call, now: i64) !void {
        const message: state.Message = .{ .author = actorName(s.who), .body = call.body.bytes, .created = now };
        switch (s.kind) {
            .tab => {
                m.leavePage();
                m.tab = call.name.bytes;
                m.query = "";
            },
            .branch => {
                m.leavePage();
                m.branch = call.name.bytes;
                m.path = "";
                m.query = "";
            },
            .open => {
                m.leavePage();
                m.path = call.name.bytes;
                m.query = "";
            },
            .select => {
                m.leavePage();
                m.selected = call.id;
            },
            .search => {
                m.query = call.name.bytes;
                m.scroll = 0;
            },
            .scroll => m.scroll = call.id,
            .dialog => {
                m.dialog = call.name.bytes;
                m.title = none;
                m.body = call.body;
            },
            .draft => {
                m.title = call.title;
                m.body = call.body;
            },
            .issue => {
                try m.issues.append(a, .{ .title = call.title.bytes, .body = message.body, .author = message.author, .created = now });
                // An agent's issue must not move the owner to another page.
                if (s.who == .owner) {
                    m.selected = @intCast(m.issues.items.len);
                    m.scroll = 0;
                }
                m.finishDraft(s.who, call.title.bytes, call.body.bytes);
            },
            .comment => {
                try m.issues.items[@intCast(call.id - 1)].comments.append(a, message);
                m.finishDraft(s.who, "", call.body.bytes);
            },
            .chat => {
                try m.chat.append(a, message);
                m.finishDraft(s.who, "", call.body.bytes);
            },
            .toggle => {
                const issue = &m.issues.items[@intCast(call.id - 1)];
                issue.open = !issue.open;
            },
            .edit => m.finishDraft(s.who, "", call.body.bytes),
            .discard => m.finishDraft(s.who, "", ""),
            .owner_only => if (h.eq(m.dialog, "connect")) m.closeDraft(),
            .refresh => {},
            .unknown => unreachable,
        }
        m.version += 1;
    }

    fn leavePage(m: *Model) void {
        m.scroll = 0;
        m.closeDraft();
    }

    fn closeDraft(m: *Model) void {
        m.dialog = "";
        m.title = none;
        m.body = none;
    }

    fn finishDraft(m: *Model, who: Who, title: Str, body: Str) void {
        if (who == .owner or (h.eq(m.title.bytes, title) and h.eq(m.body.bytes, body))) m.closeDraft();
    }

    /// Names every field of State, so a new field without a default stops compilation here.
    fn view(m: *const Model, a: h.Allocator) !state.State {
        const issues = try a.alloc(state.Issue, m.issues.items.len);
        for (m.issues.items, 0..) |issue, i| issues[issues.len - 1 - i] = .{
            .id = @intCast(i + 1),
            .title = issue.title,
            .body = issue.body,
            .author = issue.author,
            .created = issue.created,
            .open = issue.open,
            .comments = issue.comments.items,
        };
        return .{
            .version = m.version,
            .branch = m.branch,
            .path = m.path,
            .tab = m.tab,
            .issues = issues,
            .selected = m.selected,
            .chat = m.chat.items,
            .agents = &.{},
            .pairing = null,
            .query = m.query,
            .scroll = m.scroll,
            .dialog = m.dialog,
            .title = m.title.bytes,
            .body = m.body.bytes,
        };
    }
};

const Failure = struct { at: usize = 0, what: Str, expected: Str, actual: Str };

const Run = struct {
    a: h.Allocator,
    db: h.Db,
    model: Model = .{},
    // The clock runs backwards, so sorting by time instead of by id is noticed.
    now: i64 = 1_000_000_000,
    /// SQL that imitates a defect. Only the test of this harness sets it.
    defect: ?Str = null,

    fn open(a: h.Allocator, defect: ?Str) !Run {
        const db = try h.Db.open(a, ":memory:");
        errdefer db.deinit();
        try state.init(db);
        return .{ .a = a, .db = db, .defect = defect };
    }

    fn apply(r: *Run, s: Step) !?Failure {
        r.now -= 1;
        const call = try Call.init(r.a, s, &r.model);
        const refused = r.model.refusal(s, call);
        const expected: Str = if (refused) |err| @errorName(err) else "accepted";

        try r.db.exec("BEGIN IMMEDIATE");
        var actual: Str = "accepted";
        if (state.apply(r.db, call.request, actorName(s.who), s.who == .owner, r.now, call.content)) |token| {
            if (token != null) actual = "returned a token";
        } else |err| {
            actual = @errorName(err);
        }
        const accepted = h.eq(actual, "accepted");
        if (accepted) if (r.defect) |sql| try r.db.run(sql, .{});
        try r.db.exec(if (accepted and s.fault != .rollback) "COMMIT" else "ROLLBACK");

        if (!h.eq(expected, actual)) return .{ .what = "outcome", .expected = expected, .actual = actual };
        if (refused == null and s.fault != .rollback) try r.model.accept(r.a, s, call, r.now);
        return r.compare("state");
    }

    /// Compares all visible state. JSON covers every nested field and prints on failure.
    fn compare(r: *Run, what: Str) !?Failure {
        const expected = try std.json.Stringify.valueAlloc(r.a, try r.model.view(r.a), .{});
        const seen = state.load(r.db, r.now) catch |err| return .{ .what = "load", .expected = expected, .actual = @errorName(err) };
        const actual = try std.json.Stringify.valueAlloc(r.a, seen, .{});
        if (h.eq(expected, actual)) return null;
        return .{ .what = what, .expected = expected, .actual = actual };
    }
};

fn replay(a: h.Allocator, steps: []const Step, defect: ?Str) !?Failure {
    var r = try Run.open(a, defect);
    defer r.db.deinit();
    if (try r.compare("initial state")) |failure| return failure;
    for (steps, 0..) |step, i| {
        if (try r.apply(step)) |found| {
            var failure = found;
            failure.at = i;
            return failure;
        }
    }
    // Opening an existing database runs the schema again. It must change nothing.
    try state.init(r.db);
    if (try r.compare("state after init")) |found| {
        var failure = found;
        failure.at = steps.len;
        return failure;
    }
    return null;
}

fn fails(steps: []const Step, defect: ?Str, what: Str) !bool {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const failure = try replay(arena.allocator(), steps, defect) orelse return false;
    return h.eq(failure.what, what);
}

const max_history = 64;

/// Removes steps and resets fields while the same kind of failure remains.
fn minimize(steps: []Step, defect: ?Str, what: Str) ![]Step {
    var trial: [max_history]Step = undefined;
    var rest = steps;
    var changed = true;
    while (changed) {
        changed = false;
        var i = rest.len;
        while (i > 0) {
            i -= 1;
            const len = rest.len - 1;
            @memcpy(trial[0..i], rest[0..i]);
            @memcpy(trial[i..len], rest[i + 1 ..]);
            if (try fails(trial[0..len], defect, what)) {
                @memcpy(rest[0..len], trial[0..len]);
                rest = rest[0..len];
                changed = true;
            }
        }
        for (rest) |*step| {
            inline for (.{ "who", "fault", "field", "a", "b" }) |name| {
                const kept = @field(step, name);
                const simple = @field(Step{ .kind = .refresh }, name);
                if (kept != simple) {
                    @field(step, name) = simple;
                    if (try fails(rest, defect, what)) {
                        changed = true;
                    } else {
                        @field(step, name) = kept;
                    }
                }
            }
        }
    }
    return rest;
}

fn clip(text: Str) Str {
    return text[0..@min(text.len, 4000)];
}

fn check(steps: []const Step) !void {
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const first = try replay(a, steps, null) orelse return;
    const copy = try a.dupe(Step, steps[0..@min(steps.len, first.at + 1)]);
    const small = try minimize(copy, null, first.what);
    const last = try replay(a, small, null) orelse first;
    std.debug.print("Grove {s} differs at step {d}\nexpected {s}\nactual   {s}\nAdd this history to regressions:\n&.{{\n", .{ last.what, last.at, clip(last.expected), clip(last.actual) });
    for (small) |step| std.debug.print("    .{{ .kind = .{s}, .who = .{s}, .fault = .{s}, .field = {d}, .a = {d}, .b = {d} }},\n", .{ @tagName(step.kind), @tagName(step.who), @tagName(step.fault), step.field, step.a, step.b });
    std.debug.print("}},\n", .{});
    return error.GroveStateMismatch;
}

/// Minimized histories of past failures.
const regressions = [_][]const Step{};

/// A history and its final state. The numbers and texts are written by hand, so
/// they still hold if the model and the code share a mistake.
const Seed = struct {
    steps: []const Step,
    version: i64,
    branch: Str = "",
    path: Str = "",
    tab: Str = "code",
    query: Str = "",
    scroll: i64 = 0,
    selected: i64 = 0,
    dialog: Str = "",
    title: Str = "",
    body: Str = "",
    issues: usize = 0,
    open: usize = 0,
    comments: usize = 0,
    chat: usize = 0,

    fn verify(seed: Seed) !void {
        try check(seed.steps);
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        var r = try Run.open(arena.allocator(), null);
        defer r.db.deinit();
        for (seed.steps) |step| try t.expect(try r.apply(step) == null);
        const s = try state.load(r.db, r.now);
        var opened: usize = 0;
        var comments: usize = 0;
        for (s.issues) |issue| {
            opened += @intFromBool(issue.open);
            comments += issue.comments.len;
        }
        try t.expectEqual(seed.version, s.version);
        try t.expectEqual(seed.scroll, s.scroll);
        try t.expectEqual(seed.selected, s.selected);
        try t.expectEqual(seed.issues, s.issues.len);
        try t.expectEqual(seed.open, opened);
        try t.expectEqual(seed.comments, comments);
        try t.expectEqual(seed.chat, s.chat.len);
        try t.expectEqualStrings(seed.branch, s.branch);
        try t.expectEqualStrings(seed.path, s.path);
        try t.expectEqualStrings(seed.tab, s.tab);
        try t.expectEqualStrings(seed.query, s.query);
        try t.expectEqualStrings(seed.dialog, s.dialog);
        try t.expectEqualStrings(seed.title, s.title);
        try t.expectEqualStrings(seed.body, s.body);
    }
};

/// The fuzz target also starts from these histories. Keep `corpus` the same length.
const seeds = [_]Seed{
    .{ .steps = &.{}, .version = 1 },
    // An agent posts other text while the owner edits a file.
    .{
        .steps = &.{
            .{ .kind = .open, .a = 2 },
            .{ .kind = .scroll, .a = 2 },
            .{ .kind = .dialog, .a = 1, .b = 1 },
            .{ .kind = .draft, .b = 3 },
            .{ .kind = .chat, .who = .agent, .b = 2 },
        },
        .version = 6,
        .path = "src/main.zig",
        .scroll = 40,
        .dialog = "edit",
        .body = "two",
        .chat = 1,
    },
    // An agent submits exactly what the owner typed. This closes the draft and keeps the page.
    .{
        .steps = &.{
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .issue, .who = .agent, .a = texts.len, .b = texts.len },
        },
        .version = 4,
        .issues = 1,
        .open = 1,
    },
    // Issues are created, selected, closed and reopened. Comments stay with their issue.
    .{
        .steps = &.{
            .{ .kind = .scroll, .a = 2 },
            .{ .kind = .issue, .a = 2, .b = 3 },
            .{ .kind = .issue, .who = .agent, .a = 3 },
            .{ .kind = .comment, .who = .agent, .a = 1, .b = 2 },
            .{ .kind = .select, .a = 2 },
            .{ .kind = .toggle, .who = .agent, .a = 1 },
            .{ .kind = .toggle, .a = 1 },
            .{ .kind = .toggle, .a = 2 },
            .{ .kind = .comment, .a = 2, .b = 5 },
            .{ .kind = .search, .a = 2 },
        },
        .version = 11,
        .selected = 2,
        .query = "one",
        .issues = 2,
        .open = 1,
        .comments = 2,
    },
    // Each of the four ways to leave a page closes the draft.
    .{
        .steps = &.{
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .tab, .a = 1 },
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .branch, .a = 2 },
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .open, .a = 1 },
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .select },
        },
        .version = 13,
        .branch = "feature/ui",
        .path = "README.md",
        .tab = "issues",
    },
    // Refused and undone actions keep the draft and the version.
    .{
        .steps = &.{
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .tab, .fault = .rollback, .a = 1 },
            .{ .kind = .tab, .a = 5 },
            .{ .kind = .branch, .a = 4 },
            .{ .kind = .open, .a = 5 },
            .{ .kind = .select, .a = 1 },
            .{ .kind = .issue, .a = 1, .b = 2 },
            .{ .kind = .chat, .b = 1 },
            .{ .kind = .comment, .a = 1, .b = 2 },
            .{ .kind = .toggle, .a = 0 },
            .{ .kind = .draft, .fault = .missing, .a = 3 },
            .{ .kind = .draft, .fault = .oversized, .field = 1, .a = 3 },
            .{ .kind = .scroll, .fault = .malformed },
            .{ .kind = .search, .fault = .wrong_type },
            .{ .kind = .dialog, .a = 1 },
            .{ .kind = .owner_only, .who = .agent },
            .{ .kind = .unknown },
            .{ .kind = .issue, .fault = .rollback, .a = 2, .b = 2 },
        },
        .version = 3,
        .dialog = "new_issue",
        .title = "one",
        .body = "two",
    },
    // An undone issue leaves no row, comment or gap in the ids.
    .{
        .steps = &.{
            .{ .kind = .issue, .fault = .rollback, .a = 2, .b = 3 },
            .{ .kind = .issue, .a = 2 },
            .{ .kind = .comment, .who = .agent, .fault = .rollback, .a = 1, .b = 2 },
            .{ .kind = .chat, .who = .other_agent, .b = 2 },
            .{ .kind = .chat, .b = 3 },
            .{ .kind = .comment, .a = 1, .b = 3 },
            .{ .kind = .toggle, .fault = .rollback, .a = 1 },
        },
        .version = 5,
        .selected = 1,
        .issues = 1,
        .open = 1,
        .comments = 1,
        .chat = 2,
    },
    // Cancelling closes the connect dialog and no other.
    .{
        .steps = &.{
            .{ .kind = .dialog, .a = 3 },
            .{ .kind = .owner_only, .who = .agent },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .owner_only },
            .{ .kind = .dialog, .a = 2 },
            .{ .kind = .draft, .a = 2, .b = 3 },
            .{ .kind = .owner_only },
        },
        .version = 7,
        .dialog = "new_issue",
        .title = "one",
        .body = "two",
    },
    // An agent's save closes the edit dialog only when the text is the same.
    .{
        .steps = &.{
            .{ .kind = .open, .a = 2 },
            .{ .kind = .dialog, .a = 1, .b = 1 },
            .{ .kind = .edit, .who = .agent, .a = paths.len, .b = 3 },
            .{ .kind = .edit, .who = .agent, .a = paths.len, .b = texts.len },
            .{ .kind = .dialog, .a = 1, .b = 1 },
            .{ .kind = .discard, .a = paths.len },
            .{ .kind = .refresh },
        },
        .version = 8,
        .path = "src/main.zig",
    },
};

/// The first value picks the seed. Eight bytes give that value whether Smith
/// reads one byte or a little-endian word for each value.
const corpus = [_]Str{
    "",
    "\x01\x00\x00\x00\x00\x00\x00\x00",
    "\x02\x00\x00\x00\x00\x00\x00\x00",
    "\x03\x00\x00\x00\x00\x00\x00\x00",
    "\x04\x00\x00\x00\x00\x00\x00\x00",
    "\x05\x00\x00\x00\x00\x00\x00\x00",
    "\x06\x00\x00\x00\x00\x00\x00\x00",
    "\x07\x00\x00\x00\x00\x00\x00\x00",
    "\x08\x00\x00\x00\x00\x00\x00\x00",
};

test "seed histories end in the expected state" {
    try t.expectEqual(seeds.len, corpus.len);
    for (seeds) |seed| try seed.verify();
    for (regressions) |steps| try check(steps);
}

test "state fields accept their limit and refuse one byte more" {
    const limits: Seed = .{
        .steps = &.{
            .{ .kind = .branch, .fault = .at_limit },
            .{ .kind = .open, .fault = .at_limit },
            .{ .kind = .search, .fault = .at_limit },
            .{ .kind = .scroll, .fault = .at_limit },
            .{ .kind = .dialog, .fault = .at_limit },
            .{ .kind = .draft, .fault = .at_limit, .b = 2 },
            .{ .kind = .draft, .fault = .at_limit, .field = 1, .a = 2 },
            .{ .kind = .issue, .fault = .at_limit, .b = 2 },
            .{ .kind = .issue, .fault = .at_limit, .field = 1, .a = 2 },
            .{ .kind = .comment, .fault = .at_limit, .field = 1, .a = 1 },
            .{ .kind = .chat, .fault = .at_limit },
            .{ .kind = .edit, .fault = .at_limit, .b = 2 },
            .{ .kind = .edit, .fault = .at_limit, .field = 1, .a = 1, .b = 2 },
            .{ .kind = .edit, .fault = .at_limit, .field = 2, .a = 1 },
            .{ .kind = .discard, .fault = .at_limit },
            // From here on every action is refused.
            .{ .kind = .select, .fault = .at_limit },
            .{ .kind = .tab, .fault = .oversized },
            .{ .kind = .branch, .fault = .oversized },
            .{ .kind = .open, .fault = .oversized },
            .{ .kind = .select, .fault = .oversized },
            .{ .kind = .search, .fault = .oversized },
            .{ .kind = .scroll, .fault = .oversized },
            .{ .kind = .dialog, .fault = .oversized },
            .{ .kind = .dialog, .a = 1, .b = 6 },
            .{ .kind = .draft, .fault = .oversized, .b = 2 },
            .{ .kind = .draft, .fault = .oversized, .field = 1, .a = 2 },
            .{ .kind = .issue, .fault = .oversized, .b = 2 },
            .{ .kind = .issue, .fault = .oversized, .field = 1, .a = 2 },
            .{ .kind = .comment, .fault = .oversized, .b = 2 },
            .{ .kind = .comment, .fault = .oversized, .field = 1, .a = 1 },
            .{ .kind = .toggle, .fault = .oversized },
            .{ .kind = .chat, .fault = .oversized },
            .{ .kind = .edit, .fault = .oversized, .b = 2 },
            .{ .kind = .edit, .fault = .oversized, .field = 1, .a = 1, .b = 2 },
            .{ .kind = .edit, .fault = .oversized, .field = 2, .a = 1 },
            .{ .kind = .discard, .fault = .oversized },
        },
        .version = 16,
        .branch = filler[0..255],
        .path = filler[0..4096],
        .query = filler[0..1024],
        .selected = 2,
        .issues = 2,
        .open = 2,
        .comments = 1,
        .chat = 1,
    };
    try limits.verify();
}

test "a planted defect is found and reduced to one step" {
    const defect = "UPDATE grove_ui SET scroll=1 WHERE dialog='connect'";
    var steps = [_]Step{
        .{ .kind = .issue, .a = 2, .b = 3 },
        .{ .kind = .chat, .who = .agent, .b = 2 },
        .{ .kind = .open, .a = 5 },
        .{ .kind = .dialog, .who = .agent, .a = 3, .b = 1 },
        .{ .kind = .draft, .a = 2, .b = 3 },
    };
    try t.expect(!try fails(&steps, null, "state"));
    try t.expect(try fails(&steps, defect, "state"));
    const small = try minimize(&steps, defect, "state");
    try t.expectEqual(@as(usize, 1), small.len);
    try t.expectEqual(Step{ .kind = .dialog, .a = 3 }, small[0]);
}

test "fixed pseudorandom histories match the state model" {
    for (0..96) |seed| {
        var x: u64 = seed;
        var steps: [24]Step = undefined;
        for (&steps) |*step| {
            var bytes: [6]u8 = undefined;
            for (&bytes) |*byte| {
                x = x *% 6364136223846793005 +% 1442695040888963407;
                byte.* = @truncate(x >> 56);
            }
            step.* = Step.decode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
        }
        try check(&steps);
    }
}

fn fuzzHistory(_: void, smith: *t.Smith) !void {
    const prefix = seeds[smith.value(u8) % seeds.len].steps;
    var steps: [max_history]Step = undefined;
    @memcpy(steps[0..prefix.len], prefix);
    const count = prefix.len + smith.value(u8) % 17;
    for (steps[prefix.len..count]) |*step| {
        const kind = smith.value(u8);
        const who = smith.value(u8);
        const fault = smith.value(u8);
        const field = smith.value(u8);
        const a = smith.value(u8);
        const b = smith.value(u8);
        step.* = Step.decode(kind, who, fault, field, a, b);
    }
    try check(steps[0..count]);
}

test "fuzz state histories match an independent model" {
    try t.fuzz({}, fuzzHistory, .{ .corpus = &corpus });
}
