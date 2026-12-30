# `@smithers/hub` — Layer 1 CitC VCS Hub

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Fork a sandbox without copying the whole repository.</strong></p>

<p align="center">
  <a href="#requirements">Requirements</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="#documentation">Documentation</a>
</p>

[![CI](https://github.com/smithersai/hub/actions/workflows/ci.yml/badge.svg)](https://github.com/smithersai/hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Overview

Hub stores file contents by hash so sandbox forks can share unchanged files. Each sandbox records its own edits in an overlay.

This platform-agnostic Layer 1 CitC VCS service uses **Effect v4 + VibeLang**. It combines content-addressed SHA-256 blob storage, compare-and-swap (CAS) metadata durability, signed principal auth, scoped tenant blob isolation, stacked changesets with 3-way rebasing, O(1) sandbox forks, and machine-checked Lean 4 proofs.

See [`docs/architecture.md`](docs/architecture.md) for the full technical design and [`AGENTS.md`](AGENTS.md) for engineering conventions.

## How Hub fits in the Smithers ecosystem

`@smithers/hub` (`smithersai/hub`) is the **Layer 1 CitC VCS and sandbox storage substrate** of the [Smithers ecosystem](https://smithers.sh):

- **Built with [VibeLang](https://vibelang.sh) (`smithersai/vibelang`) + Effect v4:** Core services (`Hub`, `ObjectStore`, `MetadataStore`, `Http`, `PackageStore`, `CloudflareWorker`) are written in `.vibe` alongside pure TypeScript binary/crypto codecs.
- **Backs [Smithers](https://smithers.sh) (`smithersai/smithers`) sandboxes and workflows:** Supplies immutable SHA-256 content-addressed blobs, byte-for-byte `SFS1` binary tree manifests, `BCH1` sibling prefetch batches for `sfsd`, O(1) sandbox forks, generation-guarded overlays, and shared `pnpm`/`bun` package stores across local `smithers-hub` daemons and Cloudflare Workers (R2 + SQL).
- **Pairs with [Smithers CI](https://ci.smithers.sh) (`smithersai/smithers-ci`) & [Smithers Action](https://github.com/smithersai/action):** Supports isolated stacked-changeset and sandbox workflows across Smithers Cloud factories, while this repository runs its own durable `gardening` and `formal-verify` flows declared in [`.smithers/factory.json`](.smithers/factory.json).

## Native Zig server

[Run the native Hub daemon](docs/zig.md) for local Git hosting, SFS reads, snapshots and peer sync. Use a fresh data directory. The native binary uses its own SQLite schema and runs independently of the Node and Worker entry points. The [S3 push log](docs/s3-push-log.md) has a separately tested [storage adapter](grove/cloud/README.md). The live daemon still stores its data in SQLite.

[**Try Banian on Mac**](https://github.com/smithersai/banian/tree/main/desktop) to browse a local Git repository, edit a private copy, connect an MCP agent, discuss issues and run a sandbox by hand. The Zig app built with zgpui embeds [the Zig core from Hub](grove/README.md) and includes a CLI. The [website, browser and Mac UI](https://github.com/smithersai/banian) live in Banian. [SFS](https://github.com/smithersai/sfs) is a separate filesystem library.

## Features

- **Injected `ObjectStore`**: Immutable SHA-256 content-addressed blobs & `SFS1` binary tree manifests with integrity verification on every `put`/`get` (`ObjectStoreDisk` with atomic temp+fsync+dir-fsync-chain, `ObjectStoreR2`, `ObjectStoreMemory`).
- **Injected `MetadataStore`**: Atomic `createIfAbsent` and `compareAndSwap` across repos, refs, commits, stacked changesets, 3-way stack rebasing, per-repo ACLs, scoped blob authorization (zero cross-tenant hash probing), durable sandbox overlays, and shared `pnpm`/`bun` package store trees (`MetadataStoreSqlite` in WAL+FULL mode, `MetadataStoreSql`, `MetadataStoreMemory`).
- **Signed Principal Security**: Fail-closed HMAC-SHA256 bearer tokens (`sh1.<payload>.<hmac>`) with constant-time `timingSafeEqual` verification, expiry checks, and repository scoping.
- **Hub-to-Hub Sync**: Any local Hub (`smithers-hub`) syncs commits and deduplicated blobs with any peer Hub (local or Cloudflare Workers) over HTTP, verifying manifest hashes and authoritative blob byte sizes.
- **Branches as folders (`HubFs`)**: real Git objects stored byte for byte, so a local `git commit` keeps its ID; creating a branch writes two rows at any repository size; one file can be 100 MiB; `git clone`, `fetch` and `push` work. On Cloudflare each account has its own Durable Object (`routeHubRequest`). See [`docs/fs-protocol.md`](docs/fs-protocol.md) and the measured [`docs/fs-limits.md`](docs/fs-limits.md).
- **Formally Verified**: 32 zero-`sorry`, zero-custom-axiom Lean 4 theorems: 16 in [`formal/HubFormal/Fs.lean`](formal/HubFormal/Fs.lean) covering what `HubFs` saves, charges, purges and collects across an account's projects, and 16 in [`formal/HubFormal/StateMachine.lean`](formal/HubFormal/StateMachine.lean) covering main-branch write protection, private repo/blob isolation, ACL revocation, atomic sandbox forks, CAS concurrency on commits & stack landing, and private-by-default peer sync.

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

Run `node ./bin/hub-server.mjs --help` for all CLI flags (`--dir`, `--port`, `--host`, `--secret`, `--dev-unsigned`, `--request-log`).

### Observe the Node daemon

Add `--request-log` to emit JSON lines on stderr. The single readiness message stays on stdout. Request logging is off by default. A successful health check produces a record like this one.

```json
{"event":"hub.request","method":"GET","route":"health","status":200,"durationMs":1.8,"outcome":"finished","dropped":0}
```

Each accepted request produces at most one record. `finished` means Node finished writing the response. A disconnect before that point produces `interrupted`, even if the status was 200. The status is `null` if headers never went out. Watch interruptions separately from HTTP failures. A slow stderr consumer can cause gaps. The next write reports the number of skipped records in `dropped`. A broken sink disables logging for the process.

For in-process metrics, pass `onRequestComplete(event)` in the options to `startNodeHubServer`. The callback receives a `NodeHubRequestEvent` with the five request fields above. Use `durationMs / 1000` for a latency histogram in seconds. Group requests by `method`, `route`, `outcome` and status class. The literal path prefixes map to `health`, `fs`, `git`, `hub` (stores, repos, blobs and sandboxes) or `other`. Unrecognized methods map to `OTHER`. Paths, query strings, identities, headers and bodies stay out of the event.

Keep callbacks fast. The server ignores exceptions and does not wait for promises. Account for exporter failures in your collector. This hook covers the Node listener, including early size refusals. A Worker or a caller of `handleHubRequest` directly needs instrumentation in its own adapter.

After building, run `pnpm exec vitest run test/nodeHttpObservation.test.ts test/daemonRecovery.e2e.test.ts` to exercise [stream interruption and backpressure](test/nodeHttpObservation.test.ts) and [logging from the packaged daemon](test/daemonRecovery.e2e.test.ts).

### Create a Repository and Fork a Sandbox

`/v1/repos` and `/v1/sandboxes` work on a repository that exists already. No HTTP route creates one, and they refuse a Git project made with `POST /v1/fs/projects`. Create it with the library, in the daemon's `--dir`. The daemon can stay up. `visibility` is `public` unless you say otherwise.

```bash
node --input-type=module -e '
import { Effect, Layer } from "effect"
import { Hub, HubLive, MetadataStoreSqlite, ObjectStoreDisk } from "@smithers/hub"

const stores = Layer.mergeAll(ObjectStoreDisk("./.hub-data/objects"), MetadataStoreSqlite("./.hub-data/meta.db"))
const createRepo = Effect.gen(function* () {
  const hub = yield* Hub
  return yield* hub.createRepo({ actor: "ada", org: "acme", name: "app", visibility: "private" })
})
console.log(await Effect.runPromise(Effect.provide(createRepo, HubLive.pipe(Layer.provide(stores)))))
'

# Against the --dev-unsigned daemon
curl -H 'x-smithers-actor: ada' http://127.0.0.1:7780/v1/sandboxes \
  -d '{ "sandboxId": "demo", "mounts": [{ "repoId": "acme/app", "ref": "main" }] }'
curl -H 'x-smithers-actor: ada' -X POST http://127.0.0.1:7780/v1/sandboxes/demo/fork
```

### HTTP API Routes

| Method & Path | Description |
| --- | --- |
| `GET /v1/health` | Public health check (`{ ok: true, service: "smithers-hub" }`) |
| `GET /v1/stores/:manager/:key/tree.sfs1` | Public `pnpm` / `bun` manifest. Pins are immutable. Revalidate `latest` and platform aliases using the ETag. |
| `GET /v1/repos` | List repositories visible to the authenticated actor (respecting token scope) |
| `GET /v1/repos/:org/:repo/refs/:ref...` | Resolve ref head commit, default branch, actor role and writability |
| `GET /v1/repos/:org/:repo/commits/:commitId` | Fetch commit metadata |
| `GET /v1/repos/:org/:repo/commits/:commitId/tree.sfs1` | Fetch binary `SFS1` tree manifest |
| `GET /v1/repos/:org/:repo/commits/:commitId/tree.json` | Fetch JSON tree entries |
| `POST /v1/repos/:org/:repo/commits` | Publish an atomic CAS commit from a manifest delta |
| `POST /v1/repos/:org/:repo/stacks` | Create a new changeset stack (`stacks/<actor>/<stackId>`) |
| `POST /v1/repos/:org/:repo/stacks/:id/rebase` | 3-way rebase stack onto updated base ref |
| `POST /v1/repos/:org/:repo/stacks/:id/land` | Maintainer-only landing onto the recorded base ref. Land children before parents. A closed parent returns HTTP 409. Custom SQL executors need `atomic`. |
| `GET /v1/blobs/:sha256` | Fetch authorized blob bytes (`private, no-store`) |
| `PUT /v1/blobs/:sha256` | Upload blob bytes (use `auto` to derive digest) |
| `POST /v1/blobs/batch` | Binary `BCH1` batch blob prefetch (max 128 blobs / 32 MiB) |
| `POST /v1/sandboxes` | Create a sandbox with repo mounts: `{ sandboxId?, mounts?: [{ repoId, ref? }] }` |
| `GET /v1/sandboxes/:id` | Fetch sandbox state (mounts, generation, overlay) |
| `POST /v1/sandboxes/:id/fork` | O(1) sandbox fork with automatic writable stack refs |
| `PUT /v1/sandboxes/:id/overlay` | CAS-guarded durable overlay checkpoint |
| `/v1/fs/...` | Projects, branches, commits, trash and usage: [`docs/fs-protocol.md`](docs/fs-protocol.md) |
| `/v1/git/:account/:name.git` | Git smart HTTP. Any user name, token as password |

Commit deltas and sandbox overlays take JSON objects with a string `path`
and an `op` of `put`, `mkdir`, `symlink` or `tombstone`. For `put`, include
the blob name in `sha256`. For `symlink`, include the string `target`.
Supply `mode` as an unsigned 32-bit JSON integer, for example `420` for
octal 0644. Sizes and generations must be nonnegative safe integers.

Every overlay entry also needs a `repoId`. To keep the existing mounts,
omit `mounts` when saving an overlay. To replace them, include each
mount's `repoId`, `ref` and `baseCommitId`. The server computes writability.
A malformed entry rejects the whole batch with HTTP 400 and leaves the
branch head or sandbox generation unchanged.

#### HTTP Error Responses

See the [filesystem protocol](docs/fs-protocol.md) for `/v1/fs` errors.
The `/v1/git` endpoint uses Git smart HTTP. On the snapshot routes, a
typed Hub error returns JSON with an `error` message and a `tag` such as
`HubInvalidInputError`. Check the HTTP status even when `tag` is absent.
An unknown route (404) or an early body size rejection (413) can return
just the `error` field. [HTTP status mapping](src/Http.vibe)

- `400` — `HubInvalidInputError` or non-size `HubStorageError`
- `401` — `HubAuthError` (missing, expired, invalid signature, or out-of-scope `sh1.` bearer token)
- `403` — `HubPermissionError` (unauthorized repo, ref, or blob scope)
- `404` — `HubNotFoundError` or unknown route
- `409` — `HubConflictError` (stale CAS `expectedHeadCommitId`, `expectedGeneration`, or duplicate resource)
- `413` — Payload exceeds `maxBodyBytes` (default `128 MiB`)
- `500` — `HubCorruptionError` (blob or manifest SHA-256 digest mismatch), or a bug in the Hub, answered without a `tag` or any detail

### Package Exports

Import the full surface from `@smithers/hub` or individual subpaths: `./Auth`, `./CloudflareObjects`, `./CloudflareWorker`, `./Errors`, `./Fs`, `./FsDirectory`, `./FsHttp`, `./FsSchedule`, `./GitFormat`, `./Http`, `./Hub`, `./Manifest`, `./Merge`, `./MetadataStore`, `./ObjectStore`, `./PackStore`, `./PackageStore`.

## Verification, Fuzzing, Benchmarks & Formal Proofs

| Gate | Cloudflare verification |
|---|---|
| Unit, integration and fuzz | 14 tests passed, including the 600-step state-machine run. |
| Lean and TypeScript | Lean 4.35.0 built the state machine and ref policy. The compiled policy matched Lean on 2,304 decisions. |
| SMT | Z3 found a witness and refuted the counterexample for each of 4 source-pinned models. |
| Safety audit | 17 production modules matched their reviewed digests. Uphill tracks drift against zero. |
| Benchmark smoke | 11 workloads ran. The manifest codec round-trip and independent merge edits passed byte-parity checks. A Cloudflare smoke run measured a median of 528.9 µs for the manifest workload. |

That run predates `HubFs`. Locally, on Node 26.5.0, 176 tests, 49 Lean theorems and helpers, 2,304 policy decisions, 4 SMT models and 34 audited modules pass.

For a file or symlink blocking a new descendant, `threeWayMergeTrees` reports the
blocking path and assigns each entry to the workspace that supplied it. Swapping
the inputs preserves that path and swaps `ours` and `theirs`. The [Lean merge
model](formal/HubFormal/Merge.lean) proves which side supplied each of two selected
entries from valid trees. The snapshot test checks path detection and reporting
in both directions on nested Unicode paths. To replay a failure, use its printed
`FUZZ_SEED` and set `FUZZ_RUNS` to the case index plus one.

For the separate HubFs merge comparison, use Git with HTTP support. Git 2.53.0
passes the 150 generated histories. Git 2.39.5 reports different conflict paths
for seed 3 in the [merge tests](test/fsMerge.test.ts). Those tests compare tree IDs for clean merges and conflict paths for merges that need a resolution.

Reproduce the checks from the repository root.

```bash
# Typecheck & compile ESM + .d.ts
pnpm run check
pnpm run build

# Unit, durability, HTTP/Worker, and fuzz test suites
pnpm run test

# Dedicated stateful (600-step) + adversarial (1,200+ randomized actor/blob/scope/CAS race) fuzzing
pnpm run test:fuzz
HUB_FUZZ_SEED=42 pnpm run test:fuzz
FUZZ_SEED=43217 FUZZ_RUNS=100 pnpm exec vitest run test/snapshot.fuzz.test.ts test/snapshotMerge.test.ts

# More random histories, crashes and races against HubFs (default 60 seeds each)
FS_FUZZ_SEEDS=1500 pnpm exec vitest run test/fsState.test.ts

# HubFs cost and limits: before | after | branches | commits | pack | workerd | large
node bench/fs.ts after --files 10000

# Reproducible latency/throughput benchmarks (warmup + p50/p95/p99/ops/sec)
pnpm run bench              # Full benchmark suite
pnpm run bench -- --smoke   # Fast CI smoke mode
pnpm run bench -- --json    # Machine-readable JSON output

# Check the Lean model, implementation parity, SMT models and safety inventory
python3 scripts/check-lean.py
(cd formal && lake build)
node verify/ref-policy.mjs
python3 verify/smt/run_smt_suite.py
python3 -B verify/smt/test_drift.py
python3 scripts/check-safety-audit.py
```

## Documentation

- [`docs/fs-protocol.md`](docs/fs-protocol.md) — The contract between a Smithers FS daemon and the Hub
- [`docs/fs-limits.md`](docs/fs-limits.md) — Measured limits and costs, with how to repeat them
- [`docs/architecture.md`](docs/architecture.md) — Blob scoping, changesets, principal security, durability, and formal proof mapping
- [`AGENTS.md`](AGENTS.md) — Coding conventions, security invariants, and `jj` workflow
- [`formal/HubFormal/StateMachine.lean`](formal/HubFormal/StateMachine.lean) — Lean 4 formal specification

## License

MIT — see [`LICENSE`](LICENSE).

## Checking the documented behavior

The session tests use the in-memory stores. They check that workspace edits leave the base untouched,
that an unchanged base preserves the edit series on rebase and that conflicting link edits preserve both histories.
Landing publishes the edited snapshot with the chosen message and one base parent.

After installing dependencies, run `pnpm exec vitest run test/snapshotSessions.e2e.test.ts` from the repository root.

See [snapshotSessions.e2e.test.ts](test/snapshotSessions.e2e.test.ts).
Update this page in the same change as a [linked test](.smithers/doc-tests.json).
