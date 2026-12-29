# Grove on Mac

Open a real Git repository, inspect a committed branch and discuss a change with an agent. The [Rust GPUI desktop](desktop/README.md) links the same [Zig core](../zig/grove.zig) as the CLI. It needs no account, network connection, daemon or separate Hub installation. The local database survives quitting and restarting.

## Try a repository

Use Apple silicon, Xcode command line tools, Git, Zig 0.17.1, SQLite, zlib and the Rust toolchain. From the Hub checkout, build the CLI and the desktop library.

```sh
zig build grove
export PATH="$PWD/zig-out/bin:$PATH"
grove state --repo "$PWD"
(cd grove/desktop && ./bundle.sh)
open grove/desktop/target/Grove.app --args --repo "$PWD"
```

The response includes `ok: true`, the selected Git commit, the root directory and an empty issue list on first use. Choose **Open repository** to change projects. Use the root of an existing, trusted, non-bare Git checkout. The tree shows the selected commit. Changes already on disk stay in the original working tree. A detached HEAD can be viewed.

From the repository root, try a discussion.

```sh
grove tab --tab issues
grove issue --title "First review" --body "Check this branch."
grove state
```

The discussion appears in the open app on its next poll. Reopen it to verify persistence. Without `--repo`, all commands use the current directory. A packaged app includes the same command at `Grove.app/Contents/Helpers/grove`.

## What is local

- One SQLite database per canonical checkout path lives under `~/.grove`. Override with an absolute, user-owned `GROVE_HOME` with mode 0700. If Grove reports `home_must_be_private`, choose a private directory. Use the same directory for each client. Moving a checkout changes the key. Do not reuse a path for a different project without retiring the original state.
- Browsing or selecting branches never checks out, creates or deletes a Git branch. The browser shows up to 1,000 local branches and 50 recent commits. File annotations use a bounded walk through 200 first-parent commits. **Refresh** rereads Git after outside changes.
- Editing an existing text file creates a private, branch-specific overlay. The underlying checkout and Git index stay untouched. Use **Changes** to see the patch. With no private edits, it shows the selected commit. `grove export` returns the original and edited text and base IDs as JSON. If the branch moved, export before discarding and reconcile the edits outside Grove. You can export by original branch name even if the branch disappeared. The editor supports 1 MiB per file and 16 MiB across 256 edits per branch. This is a local editor overlay. A mounted SFS copy, creating files, deleting files and landing reviews are separate work.
- This is a new local schema. There is no migration from Node Hub, the browser workspace or other tools. With every client stopped, back up the whole state directory before upgrading. Restore it as a unit with the corresponding app version. To retire a trial, first export edits, quit the app, stop any listeners and remove only the dedicated trial directory.

## Connect an agent

Choose **Connect agent**. Give the invitation to the intended client. A local client can claim the code within three minutes.

```sh
grove connect --repo "$PWD" --code "$CODE" --name Moss --location local
```

The one-time reply has a pending token under `data.token`. Keep it private. Check the name and code in the app and approve. Configure a local MCP client to run `grove mcp --repo /absolute/project` with that token in `GROVE_AGENT_TOKEN`. The agent calls `grove_action` with `{"action":"state"}` to read the visible workspace and action names. It can also use the CLI with the same environment variable. Never pass the token in a URL.

| Operation | Fields |
| --- | --- |
| `state`, `refresh`, `poll` | Poll with the current integer `version` to receive null until it changes |
| `tab`, `branch`, `open` | `tab` is code, issues, changes, runs or chat. Use `branch` for a local name or `path` for a relative file or directory. The empty path opens the root |
| `search`, `scroll`, `select` | `query`, integer pixel `scroll` or issue ID `selected` |
| `dialog`, `draft` | `dialog` name or empty string to close, then `title` and `body` for fields |
| `issue`, `comment`, `toggle`, `chat` | Issue uses `title` and `body`. Comment uses `selected` and `body`. Toggle uses `selected`. Chat uses `body` |
| `edit`, `discard`, `export` | Open the file first. Edit uses the same `path`, full `head` and replacement `body`. Discard takes `path` |
| `run_changes` | Numeric run `id` |

Pass `expected_version` on mutations. On a stale response, read the current state before deciding whether to act again. Clients share navigation, drafts and discussions. The desktop polls for changes about twice per second. Agent names and execution locations are self-reported. Disconnect drops the capability immediately. Tokens expire after 30 idle days. Agent sessions cannot grant access, authorize themselves, enable sync or launch jobs. Explicit owner approval and operating system controls such as the Mac folder picker stay with the user.

The local process owner can read the database and use the owner CLI. A scoped MCP token does not isolate an agent that also has unrestricted shell access to the same user account. Give untrusted clients only the scoped transport. This build does not connect a cloud agent to a Mac through browser login.

## API and synchronization

`grove api --repo PATH` reads one JSON action from standard input. The optional loopback listener accepts the same JSON at `POST /v1/action`. Set a private, random `GROVE_API_TOKEN` of at least 32 characters and run `grove serve --repo PATH --port 7790`. Send `Authorization: Bearer` with that owner secret or an approved agent token. The listener binds only to 127.0.0.1 and rejects browser origins. Keep it local. The native UI uses [the C interface](grove.h) directly.

Sync is off by default. `grove sync --branch feature --enabled true` opts one branch into synchronization with the same name at the configured HTTPS origin and immediately attempts a sync. This may push committed work or fast-forward a clean checkout. Only enable it on a trusted repository and remote. System Git runs its normal hooks and credential helpers. Use `grove sync --branch feature --enabled false` to disable future checks. The desktop checks an enabled, visible branch every 30 seconds. `grove watch` checks the selected branch while running. The next check retries after an outage. Divergent histories require human resolution. Avoid switching working-tree branches during a sync. No automatic deletion, force push, SSH or upload of uncommitted files.

## Manual CI

Only an explicit owner CLI or API action starts a run. The app shows results. No triggers or workflow files are read. For local execution start Docker and preload `alpine:3.20`. The command runs in a new network-disabled container on the selected Git archive, with no bind mounts. Private edits are excluded. A missing Docker service records a run error.

```sh
grove run --location local --command 'test -f README.md && echo verified'
grove tab --tab runs
```

The call waits for completion. Inspect the run ID in the response and `runs` in the workspace for the exit code and log. Other clients can see the running record. The local command limit is ten minutes. The 20 most recent runs can retain bounded archives. `grove run_changes --id 1` returns a base64 tar of the resulting workspace. Treat all paths and links as untrusted and inspect in isolation. Never extract over the original checkout.

See [cloud adapters](cloud/README.md) for the preview endpoint. Sending a job to Cloudflare transfers a Git archive and command. It requires an explicitly configured endpoint.

## Verification

Grove follows [Guillotine’s testing approach](https://github.com/evmts/guillotine/tree/47e4c41cefc4c249247d7b17662e2a44979d107f). Run these commands from the Hub root with Zig 0.17.1, a C compiler, SQLite and zlib development libraries, Git and Python 3. Keep Python assertions enabled. The tests create disposable repositories and private Grove homes.

| Run from the Hub root | What it checks |
| --- | --- |
| `pnpm run test:grove:unit` | Isolated Zig tests using memory and in-memory SQLite. Covers draft ownership, navigation, versions, exact UTF-8 limits, Git tree parsing, cache identity and expiry, branch isolation, rollback, capacity and retention. Needs no repo, network or running service. |
| `pnpm run test:grove:mutations` | Runs a clean control, then compiles ten [individual faults](../verify/grove_mutants.py) in a disposable copy. Each must fail the named unit test. An unrelated failure or a broken build fails the check. |
| `pnpm run test:grove:e2e` | Builds Grove, drives CLI, HTTP and MCP clients and links a separate C caller. Checks simultaneous edits, abrupt restart, revocation, patch application and eight [device scenarios](../zig/check_grove_devices.py) with real Git clones. |
| `pnpm run test:grove:fuzz` | Two coverage-guided Zig targets, a CLI and HTTP state machine, and a differential patch test using Git. See replay instructions below. |
| `pnpm run test:grove:formal` | Checks the theorem inventory, builds Lean, tests source drift detection and regenerates each fixture byte for byte. Requires the toolchain in `formal/lean-toolchain`. |
| `pnpm run bench:grove:work` | Fails when a production operation exceeds a deterministic work budget. The timing harness below measures latency separately. |

Run `pnpm run test:grove` for the whole native binary and end-to-end suite. The native binary checks the named test inventory against the compiler's test list and exercises the Lean fixtures. Set `GROVE_TEST_DOCKER=1` with Docker running and `alpine:3.20` preloaded to require the local sandbox test. For the TypeScript adapters run `(cd grove/cloud && npm ci --ignore-scripts && npm run check && npm test)`. The [Mac tests](desktop/README.md) exercise the Rust and Zig bridge and a separate GPUI interaction smoke test.

The device suite gives each clone its own Grove home. A temporary file remote permits deterministic disconnects, rewinds, competing updates and delayed pushes. It checks refs, working files, index, commit history, saved agreements and status. Replay a subset with `python3 -Bu zig/check_grove_devices.py ignored_collision overlap`. Production sync uses HTTPS. These fixtures exercise Git locally and simulate S3 with a test transport. Live network providers require separate integration testing.

### Fuzzing and replay

* [Diff search](../zig/grove_overlay.zig) must reconstruct both sides under limited search. With sufficient budget it must match the minimum edit cost from an independent dynamic program.
* [State histories](../zig/grove_state_fuzz.zig) compare observable state and errors after each action with a model that never reads SQLite. Inputs mix users and agents, malformed fields, rollbacks and dependent edits. A mismatch prints a reduced sequence to preserve in `regressions`. A planted defect exercises the reducer.
* [Private edits](../zig/fuzz_grove.py) drives three clients through races, offline revisions, restarts and stale exports. It checks source bytes and refs. [Patch replay](../zig/fuzz_grove_patches.py) applies each growing patch to a separate Git index, checks every file's bytes and executable bit, then reverses it and checks the original tree ID.

[Grove CI](../.github/workflows/grove.yml) runs 10,000 diff inputs, 2,000 state histories, 82 client operations and 32 patch rounds on pushes to main and pull requests. Scheduled and manual runs raise the native budgets to one million and 50,000 and add 600 client operations and 128 patch rounds seeded by the workflow run number. Reproduce a failure with the printed seed, step count, Python version and binary. CI saves native crash inputs on failure.

```sh
zig build fuzz-grove-diff -Doptimize=ReleaseSafe --fuzz=1M
zig build fuzz-grove-state -Doptimize=ReleaseSafe --fuzz=50K
zig build grove -Doptimize=ReleaseSafe
python3 -B zig/fuzz_grove.py --seed 3187 --steps 82
python3 -B zig/fuzz_grove_patches.py --seed 3187 --steps 32
```

### What the proofs cover

Lean checks models over histories of arbitrary length. The finite comparisons exercise production code against those models. [Source pins](../verify/grove_sync.py) require review when a corresponding implementation changes. Recheck the model assumptions, counterexamples and correspondence tests before updating a digest. The [main workflow](../.github/workflows/ci.yml) and Smithers run the comparison after building Lean.

| Model | Safety property | Production comparison |
| --- | --- | --- |
| [Branch sync](../formal/HubFormal/GroveSync.lean) | Given transitive, antisymmetric ancestry, a permitted move preserves the prior head and last agreement. Only one result per generation can publish. Disabling sync retires pending results even across re-enabling. | Zig checks all 16 ancestry inputs and compares SQLite after every step of 625 four-event schedules. These cover two delayed completions, a fresh check and changes of consent. The generation guard protects recorded state. It cannot cancel a Git command already in flight. |
| [Private edits](../formal/HubFormal/GroveOverlay.lean) | Each branch retains one base and obeys file and byte limits. A stale edit cannot overwrite another. An uninterrupted edit retains its first original. Other branches cannot change this branch's answers or rows. | [SQLite replay](../zig/grove_overlay_contract.zig) checks 21 actions in all 375 reachable states of the chosen finite inputs, starting empty, one file short of capacity or three bytes short of capacity. It checks results, private rows, bytes, reads and staleness. |
| [Push publication](../formal/HubFormal/GrovePublication.lean) | With immutable staged packs and atomic index replacement using non-reused versions, committed history remains a prefix, IDs stay unique, and retries and stale deliveries cannot republish a push. | [Adapter tests](cloud/check_log.ts) compare the durable index and rehydrated refs after each of 384 events across 96 two-writer schedules with dropped requests, lost replies and retries. |

The models assume correct storage primitives. They do not prove SQLite, Git, the network, the compiler or a deployed object store correct.

### Resource budgets

[SQL measurements](../zig/grove_cost.zig) use SQLite statement counters on the real queries. For up to 512 issues with three comments each, loading discussions must take at most six statements and stay within a linear instruction budget. Exporting one private file with 4,096 unrelated edits must avoid scans and sorts. Reading the latest 50 runs from 4,096 rows must fit a 128 KiB application buffer for the fixture, even with four 1 MiB archives. Diff search checks constant search work for one substitution with growing unchanged context, and bounded search on disjoint files. Scanning input and writing output still take linear work.

For the cloud adapter, a warm read requires one index request. Catch-up requires one additional GET per missing pack in the fixture. Any failed fetch must leave the visible cursor and refs at the last complete replay.

### Comparing performance

The [desktop bridge test](../zig/check_grove_abi.py) counts Git invocations on every run. Listing 256 entries must take no more calls than listing one, with a ceiling of nine. An unchanged poll, a disabled sync check and a stale write together must invoke Git zero times. This catches unnecessary work even on a busy CI host.

For a direct comparison, save the trusted reference executable before building the candidate with the same toolchain and optimization level. The two processes read the same repository, keep separate private state and take turns running first. The report records both binary hashes and both sets of samples.

```sh
zig build grove -Doptimize=ReleaseSafe
cp zig-out/bin/grove zig-out/grove-reference
# Build the candidate revision with the same command, then compare
GROVE_BUILD=ReleaseSafe python3 -B bench/grove.py --against zig-out/grove-reference --output /tmp/grove-pair.json
```

For a historical comparison on a quiet machine, record a baseline and repeat on the candidate revision. Changes in machine load between runs can trigger a warning even with identical binaries. Confirm it with alternating runs before attributing a slowdown to code.

```sh
export GROVE_BUILD=ReleaseSafe
zig build grove -Doptimize=ReleaseSafe
GROVE_REVISION=$(jj log --no-graph -r @ -T commit_id) python3 -B bench/grove.py --output /tmp/grove-base.json

# After building the candidate
GROVE_REVISION=$(jj log --no-graph -r @ -T commit_id) python3 -B bench/grove.py --baseline /tmp/grove-base.json --output /tmp/grove-candidate.json
```

Full runs use three warmups and 40 measured rounds with ten polls per round. Reports include raw samples, median, p95, machine details and the binary digest. A median slowdown must exceed all three thresholds to exit with code 1 — 10%, 0.25 ms and three combined estimated standard errors. Exit code 2 indicates an invalid comparison or run. Shared CI runners use `--smoke` to check correctness and publish measurements. Compare timings on matching hosts.
