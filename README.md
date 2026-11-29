# `@smithers/hub` — Layer 1 CitC VCS Hub

Platform-agnostic Layer 1 VCS Hub in Effect v4 + VibeLang.

- **Injected `ObjectStore`**: immutable SHA-256 content-addressed blobs & `SFS1` binary tree manifests with integrity verification on every put/get (`ObjectStoreDisk`, `ObjectStoreR2`, `ObjectStoreMemory`).
- **Injected `MetadataStore`**: mutable repos, refs, commits, stacked changesets, 3-way stack rebasing, per-repo ACLs, scoped blob authorization (zero cross-tenant hash probing), durable sandbox manifests/overlays, and Smithers `pnpm`/`bun` package store manifests (`MetadataStoreSqlite`, `MetadataStoreSql`, `MetadataStoreMemory`).
- **Signed Auth**: HMAC-SHA256 bearer tokens (`sh1.<payload>.<hmac>`) with constant-time verification, expiry, and repo scoping (fail-closed by default).
- **Hub-to-Hub Sync**: any local Hub (`smithers-hub`) syncs commits and deduplicated blobs with any peer Hub (local or Cloudflare Workers) over HTTP.
- **Formally verified**: core ACL, tenant isolation, CAS concurrency, fork, and sync invariants machine-checked in Lean 4 (`formal/HubFormal/StateMachine.lean`).
