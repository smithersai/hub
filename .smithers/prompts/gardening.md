# Daily Gardening Prompt - `smithersai/hub`

Run a thorough, maintainer-grade daily gardening pass on `smithersai/hub`. Act as an owner of the repository: verify every claim against live code and tests, land small high-signal improvements cleanly on `main` via isolated `jj` workspaces (never touch default `@` or invoke `git` directly), and clearly flag blockers that need human judgment.

## 1. Dead Code, Stray Artifacts & Loose Ends
- Audit `src/`, `bin/`, `formal/`, and `test/` for dead code, unchecked input/actor validation paths, and stray `.hub-data/` artifacts.
- Keep SHA-256 blob scope keys canonically lowercase (`recordBlobScope`, `getBlobsBatch`), enforce `validateActorName` on every repo/stack/sandbox/commit/sync mutation, and preserve `boundPort` handling in `src/Http.vibe` and strict CLI flag validation in `bin/hub-server.mjs`.

## 2. Unblocked Open Issues & Pull Requests
- Triage open PRs and issues; close resolved items with exact commit SHAs.
- Track `effect` (`4.0.5`) and `vibelang` (`0.0.3`) version skew against newer `effect@4.x` / `vibelang` releases and flag coordinated upgrades alongside `smithersai/sfs`.

## 3. Strict Docs, README & Packaging Parity
- Keep `README.md`, `LICENSE`, and `package.json` (`files`, `bin`, `exports` including `./GitFormat`) strictly accurate to `src/` and `bin/hub-server.mjs --help`.

## 4. Formal Verification (Lean 4) & Durability/Security Tests
- Build `formal/` via `lake build` and enforce **0 `sorry`** across `formal/HubFormal/StateMachine.lean` (16+ theorems covering blob ACL revocation, unauthorized fork mount rejection, CAS double-land prevention, and atomic `commitWithBlobs`).
- Run `pnpm run check`, `pnpm run build`, and `pnpm test` (unit, durability/reopen, CAS/`maxBytes`, R2 corruption detection, 3-way merge conflict taxonomy, CLI validation, and 600-step stateful fuzz tests).
- Add matching Lean 4 theorems and Vitest regression/fuzz tests for any state-machine or ACL invariant change.

## 5. Graduated Deterministic Smithers Cloud Crons
The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (registered in `.smithers/factory.json`):
- **`gardening`** (`50 8 * * *` America/Los_Angeles + manual): Daily gardening verification (prompt check, Lean 0-`sorry` + `lake build`, `pnpm check`, `pnpm build`, `pnpm test`, and CLI `--help` smoke check).
- **`formal-verify`** (`45 4 * * *` America/Los_Angeles + manual): Strict Lean 4 0-`sorry` + `lake build` gate plus full `pnpm check`, `pnpm build`, and durability/security/600-step stateful fuzz tests.

## 6. Report & Flag Blockers
End every gardening run with:
1. Exact pushed commit SHAs and verification summary (Lean 4, `pnpm check`, `pnpm build`, `pnpm test`).
2. PRs/issues triaged with evidence.
3. Cross-repo `effect` / `vibelang` / `sfs` coordination items clearly flagged for Will.
