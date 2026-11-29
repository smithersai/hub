# `@smithers/piper` — Layer 1 CitC VCS Hub

Platform-agnostic Layer 1 (Piper) implementation in Effect v4 + VibeLang.

- **Injected `ObjectStore`**: immutable SHA-256 content-addressed blobs & `SFS1` binary tree manifests (`ObjectStoreDisk`, `ObjectStoreR2`, `ObjectStoreMemory`).
- **Injected `MetadataStore`**: mutable repos, refs, commits, stacked changesets, per-repo ACLs, durable sandbox manifests/overlays, and Smithers `pnpm`/`bun` package store manifests (`MetadataStoreSqlite`, `MetadataStoreSql`, `MetadataStoreMemory`).
- **Hub-to-Hub Sync**: any local Hub (`piper-hub`) syncs commits and deduplicated blobs with any peer Hub (local or Cloudflare Workers) over HTTP.
- **Zero external dependencies**: GitHub or any Git remote is an optional edge adapter, never required.
