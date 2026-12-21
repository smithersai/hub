# Smithers FS protocol, version 1

The contract between a Smithers FS daemon and the Hub. It serves one folder,
`~/s/<project>/<branch>/`, with every project and branch in it.

A Hub that speaks this protocol stores **real Git objects, byte for byte**. A
commit made by `git commit` keeps its object ID in the Hub, and any Git client
can fetch it back.

Everything here is implemented and tested in this repository, except where it
says **not built**. Production Smithers Cloud runs a different
copy of the Hub and serves none of this yet.

## 1. Model

| Word | Meaning |
| --- | --- |
| account | The first half of a project ID. Bytes are stored, deduplicated and charged per account. |
| project | `account/name`, one Git repository. Both halves match `[A-Za-z0-9._-]{1,128}` and are not `.` or `..`. |
| object | A Git blob, tree, commit or tag, named by its 40-hex Git object ID (`oid`, SHA-1). |
| branch | A row: a name, a head commit, and the base it started from. It holds no files. |
| saved | Reachable from a branch head or a trash entry. The Hub keeps saved objects. |
| revision | A per-project integer. Every branch create, move, delete and restore increases it. |

There is no server-side mount. A daemon opens any number of branches of any
project at once, and the Hub learns nothing until it pushes. Uncommitted edits
stay on the machine.

## 2. Transport

- Base path `/v1/fs`. Production will prefix it with `/api/hub`. **Keep the
  path of the configured Hub URL** and append to it.
- `:account/:name` are two path segments. `:branch` is **one** segment, percent-encoded:
  `feat/x` is `feat%2Fx`.
- JSON is UTF-8. Unknown response fields must be ignored. Unknown request
  fields are ignored.
- Authentication: `Authorization: Bearer <token>`. Every route except `GET /v1/fs` needs it.
- Responses that depend on the caller carry `cache-control: private, no-store`.
- Times are integers, milliseconds since 1970 UTC.
- `next` is an opaque cursor or `null`. Send it back as `after`. `limit` above
  the maximum is lowered to the maximum, not refused.

### Versions

Every response under `/v1/fs` carries `x-sfs-protocol: 1`. A daemon may send
the same header; missing means 1.

| Case | What happens | What the daemon does |
| --- | --- | --- |
| Daemon newer than the Hub | `426`, code `protocol_unsupported`, `details: {min, max}` | Use a version in the range, or stop and say so |
| Hub without this protocol | `GET /v1/fs` answers `401` or `404` **without** `x-sfs-protocol` | Say "this Hub does not support branches as folders". Do not guess other routes |
| Old daemon, new Hub | The old routes (`/v1/repos`, `/v1/sandboxes`, `/v1/blobs`) behave as before for `snapshot` projects. Git projects are absent from `GET /v1/repos`, and every old route refuses them with `400 HubInvalidInputError`, field `format` | Nothing is corrupted. Update the daemon |

A change that an existing version 1 daemon cannot ignore gets a new number.
New routes, optional request fields and response fields do not.

### `GET /v1/fs`

No authentication. No project data.

```json
{ "protocol": 1, "minProtocol": 1,
  "limits": { "packBytes": 33554432, "packObjects": 20000, "objectBytes": 33554432,
    "deltaPackInflatedBytes": 50331648, "batchBlobs": 512, "batchBytes": 16777216,
    "missingOids": 10000, "pageEntries": 10000, "pageRows": 1000,
    "pushCommits": 5000, "pushObjects": 1000000, "trashDays": 30 } }
```

Read limits from here. Do not compile them in. These are the Node defaults. The
Cloudflare adapter defaults to 16 MiB packs and objects, 10,000 objects per
pack, 24 MiB inflated and 8 MiB batches.

### Errors

Every failure has this body, and the status in the table.

```json
{ "error": "main moved from 1f0c… to 9ab2….", "tag": "FsError",
  "code": "head_moved", "retryable": false, "details": { } }
```

`error` is one plain sentence that can be shown to a person. Branch on `code`.
`retryable: true` means the identical request may succeed later. Retry `5xx`,
`429` and dropped connections with backoff: **every request in this protocol is
safe to repeat unchanged.**

| Status | code | details |
| --- | --- | --- |
| 400 | `invalid_request` | `field` |
| 400 | `invalid_pack`, `invalid_object` | `oid` when known |
| 400 | `unsupported_path` | `path` (lossy UTF-8) |
| 401 | `unauthenticated` | |
| 403 | `read_only` | caller can read but not make this write |
| 403 | `account_forbidden` | caller does not own the account |
| 404 | `project_not_found` | also returned when the project exists and the caller cannot see it |
| 404 | `branch_not_found`, `object_not_found`, `trash_not_found`, `route_not_found` | |
| 409 | `project_exists`, `branch_exists` | |
| 409 | `head_moved` | `expected`, `current` (oid or null) |
| 409 | `not_fast_forward` | `current`, `head` |
| 409 | `objects_missing` | `missing` (at most 100 oids), `total` |
| 409 | `merge_conflict` | section 6 |
| 409 | `default_branch` | |
| 409 | `snapshot_project` | project predates Git storage |
| 409 | `object_collision` | two contents with one oid; nothing stored |
| 413 | `pack_too_large`, `object_too_large`, `push_too_large`, `batch_too_large` | `limit`, `actual` when known |
| 416 | `range_not_satisfiable` | `size` |
| 426 | `protocol_unsupported` | `min`, `max` |
| 500 | `corrupt_object` | stored bytes failed their hash; never served |
| 503 | `busy`, `storage_unavailable` | `retryable: true` |

### Roles

| Role | Read | Push, create, update, delete a branch | Push to the default branch |
| --- | --- | --- | --- |
| viewer | yes | no | no |
| contributor | yes | yes, except another person's `stacks/<actor>/…` | no |
| maintainer | yes | yes | yes |

A token restricted to some projects sees only those.

## 3. Catalog

### `GET /v1/fs/projects?after=&limit=`

Every project the caller is a **member** of, sorted by ID. A public project the
caller has no role in is not listed (that would list the whole site) but opens by name.

```json
{ "projects": [ { "project": "acme/app", "account": "acme", "name": "app",
    "format": "git", "visibility": "private", "role": "maintainer",
    "defaultBranch": "main", "revision": 42, "branches": 7 } ],
  "next": null, "version": "5b0c…" }
```

- `format` is `git`, or `snapshot` for a project that predates this protocol.
  For `snapshot`, `revision` and `branches` are `null`; show it, and say it
  cannot be opened as branches yet.
- Change detection: `ETag: "<version>"`. Send `If-None-Match: "<version>"`, or
  `?known=<version>` if reading headers is inconvenient. Unchanged is `304`
  with no body. `version` covers one page.
- Poll this one route. Ask for branches only of projects whose `revision` rose.

### `GET /v1/fs/projects/:account/:name/branches?since=&after=&limit=`

```json
{ "project": "acme/app", "revision": 42, "reset": false, "deleted": [],
  "branches": [ { "name": "fix-login", "head": "9ab2…", "tree": "77d1…",
    "base": { "branch": "main", "commit": "1f0c…", "head": "c0de…", "behind": true },
    "owner": "will", "createdAt": 1797800000000, "updatedAt": 1797800000000,
    "revision": 41 } ],
  "next": null }
```

- Sorted by percent-encoded name. No file contents and no file names.
- `ETag` is `"<revision>"`; `If-None-Match` and `?known=<revision>` answer `304`.
- `since=<revision>` returns only branches changed after it, plus the names
  `deleted` after it. `reset: true` means the Hub no longer knows that far back
  and this is the full list: drop branches that are not in it.
- Paging: keep the `revision` of the **first** page as the next `since`.
  A change made while you page is then reported again, never missed.
- `base` is `null` for the default branch and for a branch with no shared
  history. `base.commit` is the newest commit of the base branch already in this
  branch. `base.head` is `null`, and `behind` is `false`, when the base branch was
  deleted. Otherwise `behind` is `base.commit != base.head`. A base branch moving changes
  `behind` on its children without raising their own `revision`; when the base
  branch appears in a `since` response, recompute children from its new `head`.

`GET …/branches/:branch` returns one branch object.

Two branch names can want one folder (`feat/x` and `feat-x`). The daemon
resolves that: names without `/` keep their folder, and the other gets a suffix.

### `POST /v1/fs/projects`

`{ "project": "acme/app", "visibility": "private", "defaultBranch": "main", "requestId": "<uuid>" }`
→ `201` with a project object, or `200` for a repeat of the same `requestId` by
the same caller. `visibility` defaults to `private`. The first person to create
a project in an account owns the account; later projects there need the owner. In an
account that already has `snapshot` projects, that first person must be a
maintainer of the first of them.
The project has no branches until the first push.

## 4. Reading

### `GET …/trees/:oid?depth=1&after=&limit=`

`:oid` is a tree or a commit. `depth=1` lists one directory. `depth=all` lists
everything below. The body is binary, `application/octet-stream`: `SFS1`
**version 2**, little-endian.

```text
header 16 bytes
  "SFS1"   u32 version = 2   u32 count   u32 flags (bit 0: more entries follow)
entry, repeated count times
  u8  kind      1 file, 2 directory, 3 symlink, 4 submodule
  u32 mode      Git mode: 0o100644 0o100755 0o040000 0o120000 0o160000
  u64 size      bytes for file and symlink, otherwise 0
  [20]u8 oid    Git object ID (a directory's tree, a submodule's commit)
  [32]u8 sha256 of the contents for file and symlink, otherwise zero
  u16 path_len, path bytes (UTF-8, relative to the listed tree)
```

- Order is Git's depth-first order: at each level names compare as bytes, with
  directories compared as if they ended in `/`. A directory precedes its contents.
  Version 1 used plain path order and carried symlink targets; version 2 does not.
- If bit 0 is set, request again with `after=<percent-encoded path of the last entry>`.
- A symlink's target is its blob. Fetch it on `readlink`.
- `depth=1` lets `ls` cost one directory instead of one repository. Prefer it.
  A tree oid never changes meaning, so cache listings by oid forever.

### `POST …/blobs/batch`

`{ "oids": ["…"] }`, at most `batchBlobs`, together at most `batchBytes`.
The response is `BCH1`: `"BCH1"`, u32 count, then per blob **in request order**
64 hex characters of SHA-256, u32 length, bytes. Any blob missing fails the
whole request with `object_not_found`.

### `GET …/blobs/:oid`

Raw contents. Supports one `Range: bytes=a-b`. Headers: `etag: "<oid>"`, `x-sfs-sha256`.

### `GET …/commits/:oid`

```json
{ "oid": "9ab2…", "tree": "77d1…", "parents": ["1f0c…"], "shallow": false,
  "author": { "name": "Ada", "email": "ada@x.dev", "at": 1797800000000, "timezone": "+0100" },
  "committer": { "name": "Ada", "email": "ada@x.dev", "at": 1797800000000, "timezone": "+0100" },
  "message": "Fix login\n" }
```

### `GET …/compare?from=:oid&to=:oid&after=&limit=`

What changed between two commits or trees. Cost follows the number of changed
directories, not repository size.

```json
{ "from": "1f0c…", "to": "c0de…", "next": null,
  "changes": [ { "path": "src/a.ts", "status": "modified",
    "from": { "kind": "file", "mode": 33188, "oid": "…", "sha256": "…", "size": 12 },
    "to":   { "kind": "file", "mode": 33188, "oid": "…", "sha256": "…", "size": 14 } } ] }
```

`status` is `added` (`from` null), `deleted` (`to` null) or `modified`. A file
replaced by a directory is a delete plus adds. Renames are not detected.

## 5. Writing

### Create a branch: `PUT …/branches/:branch`

`{ "requestId": "<uuid>", "from": { "branch": "main" } }` → `201` branch object.

- One call, one row. The cost does not depend on the size of the repository.
- `from` defaults to the default branch. "Latest" is decided by the Hub inside
  the write, so the reply's `head` is the truth.
- `from: { "commit": "<oid>" }` starts at a commit already uploaded. It is
  verified as in a push.
- Repeating the same `requestId` answers `200` with the branch as it is now. Any
  other existing branch is `409 branch_exists`.
- Names follow `git check-ref-format`, at most 255 bytes.

### Save a commit made by plain Git

Two calls. The daemon sends Git's own objects; it never re-describes a commit.

**1. `POST …/packs`** — body: a Git packfile (version 2), `content-type:
application/x-git-packed-objects`. Reply `200 { "pack": "<sha256>", "objects": 12 }`; `pack` is
the hash of the body you sent, and `objects` counts what is now stored from it.

```sh
printf '%s\n' "$new" "^$old" | git pack-objects --revs --stdout -q --thin
```

- Deltas and thin packs are accepted; the Hub resolves them and stores whole
  objects. A pack with deltas may inflate to at most `deltaPackInflatedBytes`.
  For an import, `--window=0 --no-reuse-delta` avoids that limit and costs the
  Hub less. `--window=0` alone still copies deltas already in the local store.
- The Hub inflates and hashes every object before storing any.
- Split large uploads into packs of about 8 MiB. Order does not matter.
- Uploading stores objects. It saves nothing yet: an object no branch reaches is
  collected after 24 hours.

`POST …/objects/missing` with `{ "oids": [...] }` answers `{ "missing": [...] }`,
in this project only. It never says whether another project has an object.

**2. `POST …/branches/:branch/push`**

`{ "expectedHead": "1f0c…", "head": "9ab2…" }` →
`200 { "applied": true, "previousHead": "1f0c…", "branch": { … } }`

- The Hub checks that every object reachable from `head` is present, then moves
  the branch in one transaction. **`200` means saved:** the local copy is cache.
- `expectedHead` is the head this daemon last saw. If the branch is elsewhere:
  `409 head_moved`. Nothing is overwritten.
- `expectedHead: null` creates the branch, and is how a new project gets `main`.
- `head` must descend from `expectedHead`. After `git commit --amend` or
  `git rebase`, send `"force": true`; `expectedHead` is still enforced, and the
  replaced head goes to trash, recoverable for `trashDays`.
- `"allowShallow": true` accepts commits whose parents were not uploaded (an
  import of only the tip). They are recorded as shallow. Without it, missing
  parents are `objects_missing`.
- `push_too_large`: push an earlier commit first, then this one. One commit whose
  own tree holds more than `pushObjects` files and folders cannot be saved.
- A branch imported shallow stays shallow. Uploading its older history later does
  not extend it.

**What identity is preserved.** The commit, tree and blob bytes exactly: object
IDs, message, author, committer, time zones, parents, signatures, unusual
headers, file modes. **Not preserved:** the index, reflog, stashes, hooks,
config, notes, tags, and commits you never push. Paths must be valid UTF-8 and
no path part may be `.`, `..` or `.git`; Git allows some others, and those
commits are refused with `unsupported_path`.

`jj` stores Git commits, so the same two calls save them. Its change IDs are
kept only where jj writes them into the commit header.

### Offline commits

A push names one head and saves its whole ancestry, so a chain of offline
commits is one push of the last one, in order by construction.

1. Upload packs. Repeating one is free: same bytes, same name, no new charge.
2. Push `head` = newest commit, `expectedHead` = last confirmed head.
3. No reply? Send exactly the same push again.
   - It had landed: `200`, `applied: false`. This also holds if someone has since
     added commits on top; `branch.head` is then theirs.
   - It had not: it lands now.
   - The branch went elsewhere: `409 head_moved`. The commit stays unsaved and local.

To save a commit whose branch moved without resolving anything, create another
branch with `from: {"commit": head}`.

### Git clients

`git clone`, `fetch` and `push` work against
`<hub>/v1/git/:account/:name.git`, with any user name and the token as password.
Protocol version 2 is required to fetch (Git's default since 2.26). Pushing obeys
the same rules and limits as above, and one `git push` is one pack: past
`packBytes` Git reports only `HTTP 413` or a failed unpack. Upload in parts instead. A forced push or `--delete` goes to trash.
Tags are refused, one line each, and branches in the same push still land.

`POST …/pack` with `{ "want": [oid], "have": [oid] }` answers a self-contained
Git packfile of what `have` lacks, for a daemon that keeps a local object store.

## 6. Update

A branch learns that its base moved from `base.behind` (section 3).

### `POST …/branches/:branch/update`

`{ "expectedHead": "9ab2…", "dryRun": false }` →

`200 { "status": "merged", "previousHead": "9ab2…", "branch": { … } }`

| status | Meaning |
| --- | --- |
| `current` | Base already included. Nothing changed |
| `fast_forward` | The branch had no commits of its own; it now equals the base |
| `merged` | New merge commit with parents `[previous head, base head]`. Your commits are never rewritten |

`dryRun: true` answers the same status, or the same conflicts, and changes nothing.

`409 merge_conflict` changes nothing:

```json
{ "code": "merge_conflict", "details": { "mergeBase": "1f0c…", "onto": "c0de…", "total": 1,
  "conflicts": [ { "path": "src/a.ts", "reason": "both_modified",
    "base": { "kind": "file", "mode": 33188, "oid": "…" }, "ours": { }, "theirs": { } } ] } }
```

- `ours` is the branch, `theirs` is the base branch, as in Git. An absent side is `null`.
- `reason`: `both_modified`, `both_added`, `deleted_by_us`, `deleted_by_them`,
  `type_changed`. At most 1,000 conflicts are listed; `total` counts all.
- The Hub merges whole files. Two edits to different lines of one file are a
  conflict here. `git merge` on the machine may still merge them; push the result.
- `details.reason: "ambiguous_merge_base"` or `"no_shared_history"` with an
  empty list means the histories cannot be merged by the Hub.

### Moving a mount without losing edits

The Hub cannot see uncommitted edits, so the daemon protects them:

1. `compare?from=<mounted commit>&to=<branch.head>`.
2. For each changed path with no local edit: replace the base entry.
3. For each changed path that **is** edited locally, or lies under or over an
   edited path: keep the edit, report the path. Do not move the mount's base
   for a commit until the person resolves it.

## 7. Delete

`rm -rf ~/s/app/fix-login` must call **nothing** here. It removes a folder.

| Call | Result |
| --- | --- |
| `DELETE …/branches/:branch?expectedHead=<oid>` | `200 { "id", "name", "head", "reason", "deletedAt", "recoverableUntil" }`. Repeating it answers the same entry |
| `GET …/trash?after=&limit=` | `{ "entries": [ … ], "next" }`. `reason` is `deleted` or `replaced` (a forced push) |
| `POST …/trash/:id/restore`, body `{ "as": "name" }` optional | `200` branch object. `409 branch_exists` if the name is taken. Repeating it answers the restored branch |
| `DELETE …/trash/:id` | `200 { "id" }`. Gives up recovery now. Repeating it is `200` |

`expectedHead` is required, so a branch someone else just pushed to is not
deleted. The default branch cannot be deleted. After `recoverableUntil` the
entry is gone and its bytes are collected.

## 8. Usage

`GET /v1/fs/accounts/:account/usage`, account owner only.

```json
{ "account": "acme", "uniqueBytes": 209000000, "files": 11840,
  "metadataBytes": 4100000, "metadataObjects": 1900 }
```

- **`uniqueBytes` is the number to charge for:** the uncompressed size of every
  distinct file content the account stores, once, however many branches,
  commits, paths or projects of that account hold it. Branches are free.
- Trees and commits are `metadataBytes`, reported and not charged.
- Two accounts that store the same bytes each pay for them, and the Hub keeps
  two copies. Sharing across accounts would reveal who has a file.
- A byte cannot be charged twice: the counter changes only in the same
  transaction that inserts or removes the object's single row, whose key is
  `(account, oid)`. A retry, a race or a crash cannot insert that row twice.
- Uploaded bytes count from upload. Trash counts until it is collected, because
  it is still stored. The number falls when collection runs, not at the delete.

## 9. GitHub

| | State |
| --- | --- |
| Import a repository from a machine | Works through section 5: pack a clone, upload, push. All object IDs match GitHub |
| Export to GitHub | Works from a machine: `git fetch` from the Hub, `git push` to GitHub. Same object IDs |
| Hub fetches from GitHub by itself | **Not built.** Production has a separate importer capped at 100 files and 4 MiB |
| Hub pushes to GitHub by itself | **Not built.** Needs a GitHub App credential and a durable job |
| Pull requests, issues, tags, LFS contents | **Not built.** LFS pointer files are stored as ordinary files |

## 10. For the operator

- `HubFs.collect(project)` drops expired trash and unreachable objects. Nothing
  runs it by itself: schedule it daily per project.
- One Durable Object executes one project's writes in order. See
  [`fs-limits.md`](fs-limits.md) for measured limits and costs.
