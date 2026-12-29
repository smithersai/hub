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

```sh
zig build grove test-grove
python3 -B zig/check_grove.py
GROVE_TEST_DOCKER=1 pnpm run test:grove
```

The Docker variant requires the image above. The checks use temporary Git fixtures, test a real fast-forward and a conflict, exercise CLI, loopback and MCP clients, and confirm that user files survive private editing. [Desktop checks](desktop/README.md) exercise GPUI separately.
