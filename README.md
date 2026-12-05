# `@smithers/hub` — Layer 1 CitC VCS Hub

Platform-agnostic Layer 1 VCS Hub written in Effect v4 + VibeLang.

## Features

- **Injected `ObjectStore`**: immutable SHA-256 content-addressed blobs & `SFS1` binary tree manifests with integrity verification on every `put`/`get` (`ObjectStoreDisk`, `ObjectStoreR2`, `ObjectStoreMemory`).
- **Injected `MetadataStore`**: mutable repos, refs, commits, stacked changesets, 3-way stack rebasing, per-repo ACLs, scoped blob authorization (zero cross-tenant hash probing), durable sandbox manifests/overlays, and Smithers `pnpm`/`bun` package store manifests (`MetadataStoreSqlite`, `MetadataStoreSql`, `MetadataStoreMemory`).
- **Signed Auth**: HMAC-SHA256 bearer tokens (`sh1.<payload>.<hmac>`) with constant-time verification, expiry, and repo scoping (fail-closed by default).
- **Hub-to-Hub Sync**: any local Hub (`smithers-hub`) syncs commits and deduplicated blobs with any peer Hub (local or Cloudflare Workers) over HTTP, verifying manifest hashes and authoritative blob byte sizes.
- **Formally Verified**: 16 zero-`sorry` Lean 4 theorems in [`formal/HubFormal/StateMachine.lean`](formal/HubFormal/StateMachine.lean) covering main-branch write protection, private repo/blob isolation, ACL revocation, atomic sandbox forks, CAS concurrency on commits & stack landing, and private-by-default peer sync.

## Requirements

- Node.js `>=22.19.0` (uses built-in `node:sqlite`)
- `pnpm` (with `effect ^4.0.0` peer dependency)
- Lean 4 toolchain (`lake`) for formal proof verification (see [`formal/lean-toolchain`](formal/lean-toolchain))

## Quickstart

### Build & Run the Local Daemon (`smithers-hub`)

```bash
pnpm install
pnpm run build

# Production / authenticated mode (secret >= 16 bytes, or set SMITHERS_HUB_AUTH_SECRET)
node ./bin/hub-server.mjs --dir ./.hub-data --port 7780 --secret "replace-with-32-byte-hmac-secret"

# Local development / test mode (allows unsigned x-smithers-actor header)
node ./bin/hub-server.mjs --dir ./.hub-data --port 7780 --dev-unsigned
```

Run `node ./bin/hub-server.mjs --help` for all CLI flags (`--dir`, `--port`, `--host`, `--secret`, `--dev-unsigned`).

### HTTP API Routes

| Method & Path | Description |
| --- | --- |
| `GET /v1/health` | Public health check (`{ ok: true, service: "smithers-hub" }`) |
| `GET /v1/stores/:manager/:key/tree.sfs1` | Public `pnpm` / `bun` package store `SFS1` manifest |
| `GET /v1/repos` | List repositories visible to the authenticated actor (respecting token scope) |
| `GET /v1/repos/:org/:repo/refs/:ref...` | Resolve ref head commit, actor role, and writability |
| `GET /v1/repos/:org/:repo/commits/:commitId` | Fetch commit metadata |
| `GET /v1/repos/:org/:repo/commits/:commitId/tree.sfs1` | Fetch binary `SFS1` tree manifest |
| `GET /v1/repos/:org/:repo/commits/:commitId/tree.json` | Fetch JSON tree entries |
| `POST /v1/repos/:org/:repo/commits` | Publish an atomic CAS commit from a manifest delta |
| `POST /v1/repos/:org/:repo/stacks` | Create a new changeset stack (`stacks/<actor>/<stackId>`) |
| `POST /v1/repos/:org/:repo/stacks/:id/rebase` | 3-way rebase stack onto updated base ref |
| `POST /v1/repos/:org/:repo/stacks/:id/land` | Maintainer-only CAS land onto base ref |
| `GET /v1/blobs/:sha256` | Fetch authorized blob bytes (`private, no-store`) |
| `PUT /v1/blobs/:sha256` | Upload blob bytes (use `auto` to derive digest) |
| `POST /v1/blobs/batch` | Binary `BCH1` batch blob prefetch (max 128 blobs / 32 MiB) |
| `POST /v1/sandboxes` | Create a sandbox with repo mounts |
| `GET /v1/sandboxes/:id` | Fetch sandbox state (mounts, generation, overlay) |
| `POST /v1/sandboxes/:id/fork` | O(1) sandbox fork with automatic writable stack refs |
| `PUT /v1/sandboxes/:id/overlay` | CAS-guarded durable overlay checkpoint |

## Verification

```bash
pnpm run check          # Typecheck src and test with VibeLang
pnpm run build          # Compile ESM + .d.ts to dist/esm/
pnpm test               # Unit, security, concurrency, and 600-step fuzz suites
(cd formal && lake build) # Machine-check all 16 Lean 4 theorems (0 sorry)
```

## License

MIT — see [`LICENSE`](LICENSE).
