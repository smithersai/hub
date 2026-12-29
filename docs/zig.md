# Native Hub daemon

The Zig daemon serves Git smart HTTP, [Smithers FS v1](fs-protocol.md) and the snapshot API on one local port. It stores bytes, grants and references in a single SQLite database. It implements Git object, delta, packet and pack handling in Zig. The executable needs neither a Git installation nor a JavaScript runtime.

Use a fresh directory for evaluation. The Node daemon, npm exports and Cloudflare deployment keep their existing formats and entry points.

## Build and try a local project

The tested build uses Zig 0.17.1 on Apple silicon with the macOS command line tools. The build links libc, SQLite 3.35 or later and zlib 1.2.9 or later. Install their development headers and native libraries before building. Other native targets are unverified.

```sh
zig version
zig build
zig build test
zig-out/bin/smithers-hub --help
```

For a disposable local test, run the following in a terminal. Keep unsigned mode on a trusted loopback interface. Anyone who can connect in unsigned mode can choose their actor.

```sh
state=$(mktemp -d)
env -u SMITHERS_HUB_AUTH_SECRET zig-out/bin/smithers-hub \
  --dir "$state" --host 127.0.0.1 --port 7780 --dev-unsigned
```

The first stdout line is JSON containing `ready: true`, the bound URL, port and data directory. Use `--port 0` for an ephemeral port. In a second terminal, create and inspect a private Git project.

```sh
url=http://127.0.0.1:7780
curl -fsS "$url/v1/health"
curl -fsS -H 'x-smithers-actor: ada' "$url/v1/fs/projects" \
  -d '{"project":"ada/app","requestId":"first-project"}'
curl -fsS -H 'x-smithers-actor: ada' "$url/v1/fs/projects/ada/app/branches"
```

Health returns `{"ok":true,"service":"smithers-hub"}`. The new project reports `role` as `maintainer`, revision zero and an empty branch list. Repeating the create with the same request ID returns the existing project. Stop the daemon with Ctrl-C. Restart with the same directory and repeat the last request to check persistence. Remove only the disposable directory when done.

## Signed clients

Set `SMITHERS_HUB_AUTH_SECRET` through a trusted environment or use `--secret` with at least 16 bytes. A configured secret disables unsigned actor headers. Startup fails with `AuthenticationRequired` when both the secret and the explicit development flag are absent. A short secret fails even with the flag.

Use an existing Hub `sh1.` bearer token issued by a trusted signer using [the shared format](../src/Auth.ts). The actor, expiry and optional repository list are enforced. For example, with a token for `ada` in `HUB_TOKEN` and the signed server listening on the same port, run

```sh
curl -fsS -H "Authorization: Bearer $HUB_TOKEN" \
  http://127.0.0.1:7780/v1/fs/projects
```

The corresponding Git remote is `http://127.0.0.1:7780/v1/git/ada/app.git`. Use any user name and supply the token as the password through the client's credential prompt or helper. Keep tokens out of remote URLs. Git protocol v2 is required for fetching. The daemon serves cleartext HTTP. Use a trusted TLS terminator for any non-loopback deployment. The local daemon has no built-in TLS server, rate limiter or slow-client timeouts.

Only an account's named owner can create projects in it. Grant and revoke project membership through the filesystem member routes. A scoped token cannot manage membership. Viewers cannot write Git objects. Contributors cannot update the default branch or another actor's stack. A client without read access gets the same response as for a missing project.

## Snapshot administration

Snapshot projects and Git projects are separate. The following flags perform trusted local operations before the listener starts. Omit creation flags when reopening a directory.

| Flags | Effect |
| --- | --- |
| `--owner ada --create-snapshot org/docs` | Create a private snapshot repository with an initial commit on `main`. |
| `--owner ada --grant-role org/docs bob contributor` | Grant a snapshot role as an existing maintainer. |
| `--owner ada --revoke-role org/docs bob` | Revoke a snapshot role. |
| `--owner ada --sync-from https://peer.example org/docs main` | Import the peer's current snapshot for one ref. New mirrors default to private. |
| `--expected-head ID` | With `--sync-from`, refuse a refresh unless the local ref still names this commit. |

Set `SMITHERS_HUB_PEER_TOKEN` for the peer separately from the local signing secret. Unsigned peer access requires the development flag. The peer client accepts HTTPS or loopback HTTP and refuses redirects. It validates the manifest hash, file hashes and byte counts, then checks access and the destination head again when publishing. A failed peer fetch leaves the local ref unchanged.

## Compatibility and operating limits

| Surface | Native behavior and differences |
| --- | --- |
| Git smart HTTP | Clone, fetch, push, shallow history, deepening, forced updates and deletes. Branches only. Mixed pushes report errors per ref. Tags, LFS services and Git protocol v0 fetch are unsupported. |
| FS catalog and objects | Project/member management, paged branches and revision deltas, Git packs including thin and offset deltas, multipart files, missing objects, SFS1 v2, BCH1, ranges, commit metadata, compare and pack export. Commit bytes are unchanged. Metadata displays UTF-8 and Latin-1, with replacement for invalid text. |
| FS mutations | Expected-head checks, idempotent retries, branch creation and restoration, fast-forward and whole-file three-way updates, conflict details, trash, purge, usage and collection. Operator-managed organizations and account transfers are unavailable. |
| Snapshots | Repository list, refs, commits, JSON and SFS1 v1 trees, scoped blobs and batches, stacks, rebase, landing, sandbox creation, forks and generation-checked overlays. Package store manifest reads are public. Package registration and sandbox sharing remain trusted Zig APIs in [snapshot.zig](../zig/snapshot.zig). |
| Transport | HTTP/1.1, one request per connection. Four connections may read concurrently. SQLite transactions, pack expansion and batch work run serially after request input and before response writes. `--request-log` writes compact JSON lines on stderr. The Node callback and dropped-record accounting remain Node-specific. Some errors use shorter messages and fewer detail fields. |
| Storage | The default path is `.hub-zig/hub-zig.db`. WAL with full synchronous commits, foreign keys and a five-second busy timeout. No R2, Durable Object or interchangeable storage adapter. The Lean and SMT checks for the existing implementation do not certify this binary. |

Read `GET /v1/fs` for negotiated limits. One pack can carry 32 MiB compressed and 20,000 objects. The native limit on a tree is 16 MiB, an inflated pack 128 MiB and a push 100,000 objects or 5,000 new commits. A delta pack shares 48 MiB between instructions, bases and results. Files up to 100 MiB can arrive as parts. The native implementation buffers complete parts, files, verified ranges and exported packs in memory. Export buffers are capped at 128 MiB, graph walks for export and collection at 500,000 distinct objects, and recursive three-way merges at 128 directory levels. The advertised byte budget describes request admission. It does not bound total process memory. Large operations can need several times their payload size. Prefer small local projects.

### What survives a restart

A branch update verifies the reachable Git objects in the project before writing commit rows. It publishes the proofs, parent links, branch state, revision and any displaced head in one transaction. A failed check rolls the transaction back. A Git push with several refs uses savepoints for individual commands. Each object is stored once per account. A separate grant controls which projects can use it, and usage is computed from stored object rows. Every object read verifies the Git identity and SHA-256 against the stored record.

Deleting a branch or replacing history retains the previous tip in trash for 30 days. A purge traces live heads and remaining trash and removes the purged head's exclusive objects before it acknowledges success. Collection runs at startup and every six hours to expire trash and reclaim unsaved objects and unused parts after 24 hours. Collection failures roll back the affected project and emit an error on stderr. Monitor those errors when approaching graph limits.

### Existing data and rollback

The native store has its own schema. There is no in-place conversion for Node's `meta.db`, `packs/` or `objects/`. Keep the original service and data available. For Git, create the destination project and push the desired branches from a trusted clone. Compare the tips after fetching them back. For snapshots, use the explicit peer import per ref. These operations do not transfer memberships, sandbox state, trash or package registrations. Use the original service for data that has yet to move. Before a native upgrade, stop writes and back up the whole directory, including any SQLite sidecars. To roll back, restore that backup with the matching binary. A return to the Node daemon requires reconciling any changes made after copying the data.

## Reproduce the checks

Run `pnpm run test:zig` from the repository root after `pnpm install --frozen-lockfile`, or run the individual steps below. The Python clients use only the standard library. The last command needs the existing pnpm installation, Node test dependencies and a Git client with HTTP support.

```sh
zig fmt --check build.zig build.zig.zon zig/*.zig
zig build test
zig build
python3 -B zig/check_fs.py
python3 -B zig/check_snapshot.py
pnpm exec vitest run --config zig/vitest.config.ts test/fsHttp.test.ts
```

The [FS check](../zig/check_fs.py) exercises signed requests, competing pushes, isolation, merge conflicts, a hard restart, collection and corruption detection. The [snapshot check](../zig/check_snapshot.py) runs two real daemons, races overlay saves and verifies peer synchronization. The [Vitest fixture](../zig/fixture.ts) starts the native executable for the repository's [existing FS suite](../test/fsHttp.test.ts), including real Git clients. It grants access through HTTP and audits usage independently against SQLite. Set `HUB_ZIG` to override the executable path. The ordinary Node and formal gates remain independent.
