# AGENTS.md — `@smithers/hub`

Engineering rules and verification commands for contributors and coding agents working on Layer 1 (`@smithers/hub`).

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

## Required Verification Before Landing

```bash
pnpm run check            # VibeLang + TypeScript typecheck (src + test)
pnpm run build            # Emit ESM + .d.ts to dist/esm/
pnpm run test             # Full unit, security, durability, and fuzz suites
pnpm run test:fuzz        # 600-step stateful + 1,200+ adversarial fuzz suites
pnpm run bench -- --smoke # Fast latency/throughput smoke benchmark
(cd formal && lake build) # Machine-check all 16 Lean 4 theorems (0 sorry)
```

## Key Paths

- `src/Hub.vibe` — Core Layer 1 VCS Hub service, ACLs, CAS commits, stacks, sandboxes, peer sync
- `src/Auth.ts` — `sh1.` HMAC-SHA256 bearer token signing & constant-time verification
- `src/ObjectStore.vibe` + `src/internal/disk.ts` — Content-addressed SHA-256 store (Memory, Disk, R2)
- `src/MetadataStore.vibe` + `src/internal/sqlite.ts` — Atomic CAS KV metadata store (Memory, SQLite, SQL)
- `src/Manifest.ts` + `src/GitFormat.ts` + `src/Merge.ts` — `SFS1` binary tree codec, Git OIDs, 3-way merge
- `src/Http.vibe` + `src/CloudflareWorker.vibe` — HTTP gateway, `BCH1` batch endpoint, Worker entrypoint
- `formal/HubFormal/StateMachine.lean` — Machine-checked Lean 4 specification (16 theorems)
- `bench/run.ts` — Reproducible warmup + p50/p95/p99/ops/sec benchmark harness
- `docs/architecture.md` — Technical architecture, blob scoping, durability, and formal proof mapping
- `.smithers/factory.json` — Durable `gardening` and `formal-verify` Smithers factory flows
- `test/` — Behavioral unit/integration (`unit.test.vibe`) and fuzz (`fuzz.test.vibe`, `adversarial.fuzz.test.vibe`) suites
