# AGENTS.md — `@smithers/hub`

Engineering rules and verification commands for contributors and coding agents working on Layer 1 (`@smithers/hub`).

**Working on Banian?** Hub owns Git hosting, the Zig core, CLI, APIs and storage adapters. All product UI belongs in [smithersai/banian](https://github.com/smithersai/banian), including browser and native. Start with [Banian agent guidance](grove/AGENTS.md), including for `zig/grove*` and the CLI. The [shipping web workspace](https://banian.ai/app/) defines UX and behavior. Validate on web first and match it in a separate native Rust/GPUI implementation backed by Zig. [Local scope and measurement rules](grove/README.md#storage-used-and-saved) apply across clients.

## Version Control

- Use **Jujutsu (`jj`) ONLY** — never invoke `git` directly.
- Keep commits small, focused, and verified before pushing to `main`.

## Language & Runtime Conventions

- Written in **Effect v4 + VibeLang** (`.vibe` service/effect modules + `.ts` pure codecs/crypto/adapters).
- Targets Node.js `>=22.19.0` (built-in `node:sqlite`) and Cloudflare Workers (via injected `ObjectStoreR2` + `MetadataStoreSql`).
- Strict TypeScript settings (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly`).
- Never silently swallow errors or weaken security invariants (`HubAuthError`, `HubPermissionError`, `HubConflictError`, `HubCorruptionError`).

## Security & Durability Invariants (Do Not Break)

1. **Fail-closed auth**: Production HTTP/Worker handlers require signed HMAC-SHA256 bearer tokens (`sh1.<payload>.<hmac>`) verified with `crypto.timingSafeEqual` and a secret `>= 16` bytes. Unsigned `x-smithers-actor` requires explicit `allowUnsignedDevActor: true` / `--dev-unsigned`.
2. **Main-branch write protection**: Only `maintainer` actors may commit directly to or land stacks onto `defaultBranch`.
3. **Scoped blob isolation**: Verify blob provenance (`requireBlobReadAccess`) BEFORE performing CAS ref updates or granting destination repo/sandbox blob scopes. Never allow cross-tenant SHA-256 hash-probing.
4. **Atomic CAS everywhere**: `createIfAbsent` and `compareAndSwap` on `MetadataStore` (Memory, SQLite WAL+FULL, SQL) must guarantee at most one winner on contested ref/stack/sandbox/scope mutations.
5. **Literal prefix matching**: Never use SQL `LIKE` in `kvList` (avoids `%`/`_` wildcard injection and ASCII case-folding).
6. **Lean 4 zero-`sorry` policy**: Every theorem in `formal/HubFormal/` must compile under `lake build` with **0 `sorry`**, **0 `admit`**, and **0 custom axioms**.

7. **HubFs saves before it says so**: a branch or trash entry may name only a commit with a commit row, and a commit row is written only after everything the commit reaches was found. Branch, trash and commit rows change only in a transaction that checks and rewrites the project's state row. Collection deletes a commit row before or with the first object it vouches for, and raises `epoch`.
8. **Charge once**: `fs_usage` changes only in the transaction that inserts or deletes the object row it counts.
9. **Pack names are never reused**, so removing an old pack cannot destroy a new one.
10. **A purge ends access when it answers**, and collection finishes one that stopped halfway. Only heads keep commits. A branch's base commit must be in the history of its head, or null.
11. **No stored byte leaves unchecked**: hash a whole object, or compare a range with the CRC taken when it was hashed.
12. **Hidden and absent look alike**: every route answers a person without a role in a `git` project as if the project did not exist.
13. **Nobody claims an account over HTTP** except the one with their own name.
14. **Bound before allocating**: check a size a client declares before inflating or buffering. Take room from `bytesAtOnce` before reading a body, and from the second budget for all that unpacking or a batch holds. Take that one last, and never keep it while waiting for a client. End pages by bytes as well as rows.

## Required Verification Before Landing

```bash
pnpm run check            # VibeLang + TypeScript typecheck (src + test)
pnpm run build            # Emit ESM + .d.ts to dist/esm/
pnpm run test             # Full unit, security, durability, and fuzz suites
pnpm run test:fuzz        # 600-step stateful + 1,200+ adversarial fuzz suites
pnpm run bench -- --smoke # Fast latency/throughput smoke benchmark
(cd formal && lake build) # Machine-check all 32 numbered Lean 4 theorems (0 sorry)
python3 scripts/check-lean.py          # No sorry, admit or custom axiom
node verify/ref-policy.mjs             # Compiled ref policy against Lean
python3 verify/smt/run_smt_suite.py    # Z3 models, pinned to their source
python3 -B verify/smt/test_drift.py    # The pins notice a change
python3 scripts/check-safety-audit.py  # SAFETY.md digests. Read a module again before you replace its digest
```

## Key Paths

- `src/Hub.vibe` — Core Layer 1 VCS Hub service, ACLs, CAS commits, stacks, sandboxes, peer sync
- `src/Auth.ts` — `sh1.` HMAC-SHA256 bearer token signing & constant-time verification
- `src/ObjectStore.vibe` + `src/internal/disk.ts` — Content-addressed SHA-256 store (Memory, Disk, R2)
- `src/MetadataStore.vibe` + `src/internal/sqlite.ts` — Atomic CAS KV metadata store (Memory, SQLite, SQL)
- `src/Manifest.ts` + `src/GitFormat.ts` + `src/Merge.ts` — `SFS1` binary tree codec, Git OIDs, 3-way merge
- `src/Http.vibe` + `src/CloudflareWorker.vibe` — HTTP gateway, `BCH1` batch endpoint, Worker entrypoint
- `formal/HubFormal/StateMachine.lean` — Machine-checked Lean 4 specification (16 theorems)
- `formal/HubFormal/Fs.lean` — Model of `HubFs` storage, pushes, purges and collection (16 theorems)
- `src/Fs.vibe` + `src/internal/fs*` + `src/internal/git*` — Branches as folders over real Git objects
- `src/internal/gitName.ts` — Names no commit may hold; `src/internal/gitFile.ts` — Large files as a stream
- `src/FsDirectory.vibe` — The catalog; `src/FsSchedule.vibe` — When collection runs
- `src/CloudflareObjects.ts` — One Durable Object per account, the directory object and the router
- `src/FsHttp.vibe` + `src/GitHttp.vibe` — `/v1/fs` protocol and Git smart HTTP
- `src/PackStore.vibe` — Git packs per account (Memory, Disk, R2)
- `docs/fs-protocol.md` — The daemon's contract. Change it only with the code, and version what an old daemon can't ignore
- `bench/run.ts` — Reproducible warmup + p50/p95/p99/ops/sec benchmark harness
- `docs/architecture.md` — Technical architecture, blob scoping, durability, and formal proof mapping
- `.smithers/factory.json` — Durable `gardening` and `formal-verify` Smithers factory flows
- `test/` — Behavioral unit/integration (`unit.test.vibe`) and fuzz (`fuzz.test.vibe`, `adversarial.fuzz.test.vibe`) suites
