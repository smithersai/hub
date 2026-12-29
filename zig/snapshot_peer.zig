//! Transport for an explicit administrative import. No HTTP request to the
//! local server can select a peer. Redirects never receive an actor or token.
const std = @import("std");
const m = @import("snapshot_manifest.zig");
const S = []const u8;
const A = std.mem.Allocator;
const fmt = std.fmt.allocPrint;
const eq = m.eq;

pub const Resolution = struct {
    repoId: S,
    ref: S,
    commitId: S,
    role: S,
    defaultBranch: S = "main",
};

pub const HttpPeer = struct {
    client: std.http.Client,
    base: S,
    header: std.http.Header,

    pub fn init(a: A, io: std.Io, url: S, actor: S, token: ?S) !HttpPeer {
        const uri = try std.Uri.parse(url);
        if (uri.user != null or uri.password != null or uri.query != null or uri.fragment != null) return error.invalid_request;
        const host = try (uri.host orelse return error.invalid_request).toRawMaybeAlloc(a);
        const local = eq(host, "127.0.0.1") or eq(host, "localhost") or eq(host, "[::1]");
        if (!eq(uri.scheme, "https") and !(local and eq(uri.scheme, "http"))) return error.invalid_request;
        if (token) |t| {
            if (t.len == 0 or std.mem.findAny(u8, t, "\r\n") != null) return error.invalid_request;
        }
        return .{
            .client = .{ .allocator = std.heap.c_allocator, .io = io },
            .base = std.mem.trimEnd(u8, url, "/"),
            .header = if (token) |t| .{ .name = "authorization", .value = try fmt(a, "Bearer {s}", .{t}) } else .{ .name = "x-smithers-actor", .value = actor },
        };
    }

    pub fn deinit(peer: *HttpPeer) void {
        peer.client.deinit();
    }

    fn get(peer: *HttpPeer, a: A, path: S, max: usize) !S {
        const uri = try std.Uri.parse(try std.mem.concat(a, u8, &.{ peer.base, path }));
        var request = try peer.client.request(.GET, uri, .{
            .redirect_behavior = .not_allowed,
            .headers = .{ .accept_encoding = .omit },
            // Do not follow redirects. An actor or bearer token belongs to
            // the configured origin and to no other destination.
            .extra_headers = &.{peer.header},
        });
        defer request.deinit();
        try request.sendBodiless();
        var response = try request.receiveHead(&.{});
        switch (response.head.status) {
            .ok => {},
            .not_found => return error.not_found,
            .forbidden, .unauthorized => return error.forbidden,
            else => return error.peer_unavailable,
        }
        if ((response.head.content_length orelse 0) > max or response.head.content_encoding != .identity) return error.invalid_request;
        var transfer: [8192]u8 = undefined;
        return response.reader(&transfer).allocRemaining(a, .limited(max));
    }

    pub fn resolveRef(peer: *HttpPeer, a: A, repo: S, ref: S) !Resolution {
        const path = try fmt(a, "/v1/repos/{s}/refs/{f}", .{ repo, std.fmt.alt(std.Uri.Component{ .raw = ref }, .formatPath) });
        return std.json.parseFromSliceLeaky(Resolution, a, try peer.get(a, path, 8192), .{ .ignore_unknown_fields = true });
    }

    pub fn getCommit(peer: *HttpPeer, a: A, repo: S, id: S) !m.Commit {
        const path = try fmt(a, "/v1/repos/{s}/commits/{s}", .{ repo, id });
        return std.json.parseFromSliceLeaky(m.Commit, a, try peer.get(a, path, 8 << 20), .{ .ignore_unknown_fields = true });
    }

    pub fn getTreeSfs1(peer: *HttpPeer, a: A, repo: S, id: S) !S {
        return peer.get(a, try fmt(a, "/v1/repos/{s}/commits/{s}/tree.sfs1", .{ repo, id }), m.max_blob);
    }

    pub fn getBlob(peer: *HttpPeer, a: A, hash: S) !S {
        return peer.get(a, try fmt(a, "/v1/blobs/{s}", .{hash}), m.max_blob);
    }
};

test "bearer credentials stay on secure or loopback origins" {
    try std.testing.expectError(error.invalid_request, HttpPeer.init(std.testing.allocator, std.testing.io, "http://example.org", "alice", "secret"));
    try std.testing.expectError(error.invalid_request, HttpPeer.init(std.testing.allocator, std.testing.io, "https://example.org?query", "alice", "secret"));
}
