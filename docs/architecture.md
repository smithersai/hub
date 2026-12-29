# `@smithers/hub` Architecture

`@smithers/hub` is the platform-agnostic **Layer 1 CitC VCS Hub** for the Smithers stack. It pairs a content-addressed SHA-256 `ObjectStore` with a compare-and-swap (CAS) `MetadataStore`, exposing a uniform HTTP/Worker API for repositories, stacked changesets, O(1) forked sandboxes, durable overlays, hub-to-hub sync, and shared `pnpm`/`bun` package store trees.

The [S3 push log decision](s3-push-log.md) describes the planned Git storage model. The sections below describe the existing service.

## 1. Layered Service Architecture

All storage and transport boundaries are modeled as Effect v4 services compiled via VibeLang:

```text
+------------------------------------------------------------------------+
|  Transport Adapters                                                    |
|  - Node HTTP Daemon (`bin/hub-server.mjs` -> `startNodeHubServer`)     |
|  - Cloudflare Worker (`routeHubRequest` -> one object per account)     |
|  - Cloudflare, snapshots only (`handleCloudflareHubRequest`)           |
|  - Peer Client (`makeHubHttpPeer` -> hub-to-hub sync)                  |
+-----------------------------------+------------------------------------+
                                    |
                                    v
+------------------------------------------------------------------------+
|  HTTP Gateway (`src/Http.vibe`)                                        |
|  - Fail-closed Bearer auth (`src/Auth.ts`, HMAC-SHA256 `sh1.`)         |
|  - Bounded streaming body reader (`maxBodyBytes`, default 128 MiB)     |
|  - Path segment sanitization (no decoded `/` or NUL)                   |
|  - `BCH1` binary batch blob responses (max 128 blobs / 32 MiB)         |
|  - `/v1/fs` and `/v1/git` go to `HubFs` (section 7), not to `Hub`      |
+-----------------------------------+------------------------------------+
                                    |
                                    v
+------------------------------------------------------------------------+
|  Hub Service (`src/Hub.vibe`)                                          |
|  - Repo ACLs (`maintainer | contributor | viewer`, `public | private`) |
|  - Scoped Blob Provenance & Tenant Isolation (`NS_BLOB_SCOPE`)         |
|  - Atomic CAS Commits, Stacked Changesets & 3-Way Rebase (`Merge.ts`)  |
|  - O(1) Sandbox Forks & Generation-Guarded Overlays                    |
|  - Canonical `SFS1` Binary Tree Manifests & Git Tree/Commit OIDs       |
+-----------------+----------------------------------+-------------------+
                  |                                  |
                  v                                  v
+----------------------------------+  +----------------------------------+
|  ObjectStore (`ObjectStore.vibe`) |  | MetadataStore (`MetadataStore`) |
|  - `ObjectStoreMemory`            |  | - `MetadataStoreMemory`         |
|  - `ObjectStoreDisk` (fsync'd)    |  | - `MetadataStoreSqlite` (WAL)   |
|  - `ObjectStoreR2` (Cloudflare)   |  | - `MetadataStoreSql` (DO/PG)    |
+----------------------------------+  +----------------------------------+
```

## 2. Content-Addressed Storage & `SFS1` Binary Manifests

### `ObjectStore` Integrity

Every `put(bytes, expectedSha256?)` and `get(sha256)` validates the 64-character lowercase SHA-256 hex digest, enforces `maxBytes` (default 128 MiB), and recomputes the SHA-256 hash on read (raising `HubCorruptionError` on any mismatch).

`ObjectStoreDisk` (`src/internal/disk.ts`) stores objects at `<root>/<h[0..2]>/<h[2..4]>/<h>` with crash-safe durability:
1. If the destination already exists, verify its SHA-256 before deduplicating; silently self-heal by rewriting if on-disk corruption is detected.
2. Write to a unique temporary file (`O_CREAT | O_EXCL`, mode `0600`), `fsync` the file descriptor, atomically `rename` into place, and `fsync` the directory chain up to `rootDir`.
3. Reads open with `O_RDONLY | O_NOFOLLOW` and check `fstat.isFile()` and bounded size before reading.

### `SFS1` Tree Format & Git Interoperability

`src/Manifest.ts` implements the canonical `SFS1` little-endian binary tree codec shared byte-for-byte with Zig `sfsd`:
- **16-byte header**: magic `"SFS1"`, version `1` (`u32`), entry count (`u32`, capped at `1,000,000`), flags `0` (`u32`).
- **Sorted entries**: `kind` (`1=file`, `2=dir`, `3=symlink`), POSIX `mode` (`u32`), `size` (`u64`), 32-byte raw `sha256`, `path` (`u16` length + normalized relative UTF-8 POSIX path), and symlink `target` (`u16` length + UTF-8 bytes).
- **Strict validation**: rejects NUL bytes, unpaired UTF-16 surrogates, `.`/`..`/empty segments, duplicate paths, trailing bytes, non-directory ancestors with descendants, and non-symlink entries carrying targets.

`src/GitFormat.ts` derives deterministic Git tree and commit SHA-1 OIDs alongside Hub's collision-free SHA-256 snapshot commit ID (`sfs-commit-v1\0<repoId>\0<manifestSha256>\0...`), sorting directory entries using Git's raw UTF-8 byte rule with virtual trailing `'/'` (`0x2f`).

## 3. Blob Scoping & Tenant Isolation

Content-addressed stores deduplicate identical bytes across tenants, creating a classic hash-probing side channel if reads are authorized only by knowledge of the SHA-256 digest. `@smithers/hub` closes this completely via `NS_BLOB_SCOPE` records updated with atomic CAS retries:

```ts
interface BlobScopeRecord {
  publicStore: boolean
  repos: ReadonlyArray<string>
  uploaders: ReadonlyArray<string>
  sandboxes: ReadonlyArray<string>
}
```

Authorization in `requireBlobReadAccess(actor, sha256, allowedRepos?)` evaluates in order:
1. **Public package stores**: Blobs registered via `registerPackageStore` (`publicStore: true`) are readable by any authenticated actor.
2. **Fresh unattached uploads**: An actor may read/commit blobs they uploaded. Under a repo-scoped bearer token (`allowedRepos`), uploader access applies **only while the blob is unattached** (`repos.length === 0 && sandboxes.length === 0`); once attached to a repo or sandbox, live repo ACLs and token `allowedRepos` always govern access.
3. **Repository scopes**: The blob is readable if at least one repo in `scope.repos` is within `allowedRepos` (when present) and grants the actor a live role via `resolveActorRole`.
4. **Active sandbox overlay scopes**: The blob is readable if the actor can access a sandbox in `scope.sandboxes`, the blob is **still referenced** in `sbx.overlay`, and the actor still holds live read access to the referenced `repoId` (within `allowedRepos`).
5. **Fail-closed default**: Reject with `HubPermissionError`.

Crucially, `publishCommitAtomic` verifies provenance and authoritative blob byte sizes for **every** referenced blob **before** writing the commit or executing the CAS ref swap, and grants destination `repoId` blob scopes **only after** CAS succeeds. Failed commits or unauthorized references leave blob scopes untouched.

## 4. Changesets, Stacked Refs & 3-Way Rebase

- **Ref write policy (`canWriteRef`)**:
  - `maintainer`: may write any ref, including `defaultBranch`.
  - `contributor`: may write any non-default ref except another actor's `stacks/<other>/*` ref.
  - `viewer`: may write only their own `stacks/<actor>/*` refs.
- **Changeset commits**: `Hub.commit` resolves the base tree, applies `ManifestDeltaEntry` mutations (`put`, `mkdir`, `symlink`, `tombstone`), verifies every referenced blob's provenance and exact byte size, encodes canonical `SFS1`, computes Git OIDs, writes the per-repo commit record (`repoId:commitId`), and advances `NS_REF` via `MetadataStore.compareAndSwap`.
- **Peer defaults**. Ref resolution reports the repository’s `defaultBranch`.
  A new mirror adopts that branch after checking its name. Older peers that
  omit it keep the historical `main` fallback. Sync imports one ref at a
  time, so a default stack or sandbox needs that branch to be synced first.
  Later syncs preserve the destination repository’s own default.
- **Stacks (`createStack` / `rebaseStack` / `landStack`)**:
  - Each stack allocates an isolated ref `stacks/<actor>/<stackId>` anchored at `baseCommitId`.
  - `rebaseStack` runs `threeWayMergeTrees(base, ours=baseRefHead, theirs=stackHead)` (`src/Merge.ts`), preserving explicit directories and flagging `modify-modify`, `modify-delete`, `add-add`, `type-conflict`, and structural `file-dir-conflict` collisions cleanly.
  - A maintainer lands onto the recorded `baseRef`, which defaults to the repository default branch. The target must still point to `baseCommitId`. Only an exact match to a stack head identifies a parent. Forks can use the same prefix.
  - Land a child before its parent. Landing updates the parent ref and commit list and closes the child in one transaction. The transaction checks both refs and every participating stack row. A closed parent or changed input returns HTTP 409. A rejected child remains open and its commits stay on its own ref.
  - Custom SQL executors must implement `atomic` for stack landing. An executor without it returns a storage error before any ref or stack changes.

## 5. Principal Security & HTTP Gateway

- **Signed Bearer Tokens (`src/Auth.ts`)**: Wire format `sh1.<base64url(json)>.<base64url(hmacSha256)>`. Both signing and verification require a secret of at least 16 UTF-8 bytes, validate `actor` against `/^[A-Za-z0-9._@:-]{1,128}$/` (no slashes, control characters, or NULs), check finite `expMs >= iatMs` and `nowMs <= expMs`, validate optional `repos` scope, and verify the 32-byte MAC via `crypto.timingSafeEqual`.
- **Fail-closed HTTP (`src/Http.vibe`)**: Without `authSecret` or explicit `allowUnsignedDevActor: true`, all protected endpoints fail with `401 HubAuthError`. When `authSecret` is configured, raw `x-smithers-actor` headers are ignored.
- **Response caching**: Authorized blob reads always emit `cache-control: private, no-store`. Public package store reads emit `public, max-age=31536000, immutable` for pinned keys and `public, no-cache` + strong SHA-256 `ETag` for mutable aliases (`latest`, `<os>-<arch>`).
- **Package store names**: Each manifest record carries its pinned key. `readPackageStore` returns the bytes and whether the lookup was an alias from that same record. Platform names may contain hyphens or dots. A cache can revalidate every alias, even on an unfamiliar operating system. The existing `getPackageStoreSfs1` API still returns just the bytes.
- **Publication**: A pin and its platform and latest aliases are published together. A pin cannot replace a platform alias, or vice versa. Two different OS and architecture pairs cannot claim the same spelling. A conflict leaves all three names unchanged. Custom SQL executors must provide `atomic`. `entryCount` counts the entries in the encoded tree, including implicit directories and counting repeated paths once.
- **SQL injection & wildcard hardening**: `src/internal/sqlite.ts` uses parameterized queries exclusively and performs literal binary prefix filtering via `substr(key, 1, length(?)) = ?` — never SQL `LIKE`.

## 6. Durability & Concurrency

- **`MetadataStoreSqlite`** configures `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, and `PRAGMA busy_timeout = 5000`.
- **Compare-and-Swap (`compareAndSwap`) & `createIfAbsent`**:
  - Implemented atomically via `INSERT OR IGNORE` and `UPDATE ... WHERE namespace = ? AND key = ? AND value_json = ?` on SQLite (checking `res.changes === 1`), and mirrored in `MetadataStoreMemory` and `MetadataStoreSql`.
  - Prevents lost updates across concurrent `commit`, `landStack`, `saveOverlay` (`expectedGeneration`), `recordBlobScope`, and duplicate `createRepo`/`createSandbox`/`forkSandbox`/`createStack`.
- **O(1) Sandbox Forks**: `forkSandbox` validates read access to every mounted repository atomically (rejecting the entire fork if any mount is unreadable), clones the parent overlay metadata without mutating the parent, and promotes read-only mounts to writable `stacks/<actor>/<newSandboxId>` refs.

## 7. Branches as folders (`HubFs`)

`HubFs` stores Git repositories for the Smithers FS daemon. [`fs-protocol.md`](fs-protocol.md) is its contract. It shares tokens, role names and project rows with `Hub`, and no contents: a project is either `git` or the older `snapshot` format.

```text
fs_account <account>            owner
fs_state   <project>            revision, branch count, collection epoch
fs_branch  <project>:<name>     head, tree, base, owner
fs_trash   <project>:<id>       a deleted or force-replaced head, for 30 days, or being purged
fs_commit  <project>:<oid>      proof that everything the commit reaches is stored
fs_object  <account>/<oid>      one row per object: size, CRC, pack range or parts, projects holding it
fs_pack    <account>/<id>       pending | stored | removing, live object count
fs_usage   <account>            what to charge
PackStore  <account>/<id>       Git packs of whole zlib entries, and parts of large files

fs_member  <actor>|<project>    \
fs_owner   <account>             > the catalog: who may list what. It grants nothing
fs_project <project>            /
```

- **Upload** verifies every object in a pack, resolves deltas, stores the new ones as one pack, then inserts their rows and the charge in one transaction. Rows of objects the account already holds are updated before that, in transactions of their own: each adds the project, which charges nothing. The pack row is written first, as `pending`, so a crash leaves nothing that collection cannot find.
- **Large files** arrive as pieces of one zlib stream, up to 100 MiB inflated. The Hub inflates and hashes the stream a chunk at a time, and only then writes the object row that names the parts. No request holds the whole file.
- **Push** walks new commits and compares each tree with its first parent's. One transaction then moves the branch, writes the commit rows and checks `fs_state`. If a purge or collection ran since the walk (`epoch`), it walks again. A submodule entry in the old tree proves nothing about a file with the same ID.
- **Bases.** A branch's base commit is always in the history of its head, or null. A push that leaves the base behind finds another or clears it, so a base keeps nothing alive.
- **Collection** marks from the heads of branches and trash, and from nothing else. It deletes the commit rows nothing marked reaches, then the objects nothing marked reaches that are over 24 hours old, then empty packs. Every transaction checks `fs_state` and raises `epoch`. If anything was saved in between, collection marks again and looks for stale commit rows again before it removes another object. A pack keeps its dead bytes until its last object dies: there is no compaction.
- **Purge** marks the trash entry in one transaction, then sweeps at once, without the 24 hours, whatever only that entry reached. Collection finishes a purge that crashed.
- **Schedule.** The Node server collects at start and every six hours. An account object on Cloudflare collects one project per alarm.
- **Reads are checked.** A whole object is hashed. A range of a pack or a part is compared with the CRC taken when its bytes were hashed.
- **Clones and fetches** send commits parents first and walk each folder once. What a folder is compared with comes earlier in that order, so it was already sent or the client has it. This holds when a revert brings an old folder back.
- **Pages** of listings, comparisons and conflicts end at a row count or at `pageBytes`, whichever comes first.
- **Memory.** Request bodies wait for room in one budget (`bytesAtOnce`), and unpacking and batch reads in a second of the same size. The second is taken last, and nobody holds it while waiting for a client. What a pack may inflate to is bounded before anything is inflated. [`fs-limits.md`](fs-limits.md#memory) has the figures.
- **Small files are packed.** An import of 10,000 files is 2 R2 writes, not 10,001. Trees and commits up to 16 KiB also sit in their row, so listing most folders reads no R2 object.

### On Cloudflare

```text
Worker  routeHubRequest       checks the token, picks an object, never forwards /internal/
  |
  +-- HUB_ACCOUNTS  <account>    makeAccountObject    the account's fs_ rows and roles; alarm
  |        |  internal calls
  |        v
  +-- HUB_DIRECTORY "directory"  makeDirectoryObject  the catalog, and the snapshot Hub
```

One account's requests run in one Durable Object, so accounts cannot stall each other or fill one database. `GET /v1/fs/projects` goes to the directory object, which asks each account object to describe its own projects. The account object decides every access; a wrong catalog row can hide a project or list a name, and cannot open one.

## 8. Formal Specification (`formal/HubFormal/`)

`Nested.lean` models two adjacent levels of a stack using revisions and tree labels. Its three proofs show that closing the parent prevents a later child landing, that advancing the parent invalidates an earlier parent snapshot, and that successive child and parent landings deliver the child tree to main. They assume atomic metadata transactions. The service tests inject changes and lost replies at that boundary.

[`HttpChanges.lean`](../formal/HubFormal/HttpChanges.lean) models conditional overlay saves at the atomic metadata update. For requests carrying the same expected generation, the first valid save in serialization order wins. Rejected batches leave the generation available, and stale retries preserve both generation and overlay. The model takes validation results as inputs and assumes an atomic update. [The daemon test](../test/daemonRecovery.e2e.test.ts) checks this behavior through HTTP, then reads the winning overlay and blob from disk after a hard stop.

The Lean 4 toolchain is pinned in `formal/lean-toolchain`. Run `(cd formal && lake build)` to check the proofs and `python3 scripts/check-lean.py` to count them and reject unchecked declarations. The two main state machines have 32 numbered theorems.

| # | Theorem | Enforced Invariant |
| --- | --- | --- |
| 1 | `main_write_iff_maintainer` | Writing to `defaultBranch` is permitted iff role is `maintainer`. |
| 2 | `non_maintainer_commit_main_rejected` | Non-maintainers can never commit directly to `defaultBranch`. |
| 3 | `non_maintainer_land_rejected` | Non-maintainers can never land a stack onto `defaultBranch`. |
| 4 | `private_repo_no_acl_denied` | Private repositories grant zero access without an explicit ACL entry. |
| 5 | `private_blob_isolation` | Unauthorized actors cannot hash-probe private blobs. |
| 6 | `cas_prevents_lost_update` | Commits carrying a stale `expectedHead` are always rejected. |
| 7 | `fork_preserves_parent_and_overlay` | `forkSandbox` never mutates the parent sandbox and preserves all overlay entries. |
| 8 | `forkMount_always_writable` | Every mount produced by `forkMount` is guaranteed writable. |
| 9 | `createRepo_duplicate_rejected` | Duplicate `createRepo` calls are rejected (create-if-absent). |
| 10 | `commitWithBlobs_rejects_unauthorized_blob` | Referencing an unauthorized blob rejects the commit without mutating scopes. |
| 11 | `two_writers_same_head_second_rejected` | Two serialized writers targeting the same head cannot both succeed. |
| 12 | `syncImport_defaults_private` | Peer-sync import without explicit visibility creates a private repository. |
| 13 | `role_revocation_revokes_private_blob_access` | Revoking a private repo role immediately blocks blob reads scoped solely to that repo. |
| 14 | `forkSandbox_rejects_unauthorized_mount` | `forkSandbox` atomically rejects the entire fork if any mount is unreadable. |
| 15 | `landStack_cas_prevents_concurrent_double_land` | Two serialized `landStack` calls on the same base commit cannot both succeed. |
| 16 | `commitWithBlobs_commit_failure_returns_none` | Underlying commit failure yields `none` and grants zero destination blob scopes. |

`Fs.lean` models one account and all its projects, with files, trees, commits, submodules, commit rows and shared objects. Its theorems hold after any interleaving, in any projects, of upload, verify, push, create, delete, restore, purge, expiry and collection:

| # | Theorem | Enforced Invariant |
| --- | --- | --- |
| F1 | `saved_heads_are_complete` | Every branch and trash entry can be served in full. |
| F2 | `usage_counts_each_object_once` | The charge is each stored object's size, once. |
| F3 | `upload_idempotent` | A repeated upload changes nothing. |
| F4 | `stale_push_rejected` | A push that expects an old head is refused. |
| F5 | `second_push_from_same_head_rejected` | Two pushes from one head cannot both land. |
| F6 | `push_after_sweep_must_verify_again` | A check made before collection cannot move a branch. |
| F7 | `create_is_free` | Creating a branch stores and charges nothing. |
| F8 | `restore_undoes_delete` | Restoring brings back the deleted head. |
| F9 | `acknowledged_commit_stays_recoverable` | A saved commit is lost only by purge or expiry. |
| F10 | `recoverable_commit_is_complete` | Recoverable means every byte is there. |
| F11 | `check_is_complete` | What a push checks is enough to serve the head in full. |
| F12 | `commit_rows_are_complete` | A commit row never outlives the objects it vouches for. |
| F13 | `carrying_a_submodule_would_be_wrong` | Without the exception for submodules, F11 is false. |
| F14 | `step_stays_in_its_project` | Nothing done in one project changes another. |
| F15 | `swept_object_is_not_served` | A swept object is gone from the project, even if another project holds it. |
| F16 | `purged_content_can_be_swept` | After a purge, nothing saved protects what only that entry kept. |

The model assumes transactions are atomic. It marks from heads only, as the code does, and has no base commit: F10 and F12 cover one because it is in a head's history, which the code must ensure. It leaves out clocks, packs and parts, what a clone or fetch sends, shallow imports, roles, and whether the SQL keeps its promises. `test/fsState.test.ts`, `test/fsMerge.test.ts`, `test/fsLargeFiles.test.ts` and `test/fsAccess.test.ts` cover those against the real code.
