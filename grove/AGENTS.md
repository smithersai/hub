# Working on Banian

Read [the product contract](README.md), [Mac instructions](https://github.com/smithersai/banian/blob/main/desktop/README.md) and the repository [engineering rules](../AGENTS.md). Keep UI work in [Banian](https://github.com/smithersai/banian). Apply these rules to the CLI, Zig core, HTTP and MCP. For ABI changes, check the pinned consumer in [Banian CI](../.github/workflows/grove.yml) against the new core before updating the app pin.

## Web first, two implementations

The browser app is a shipping product and the official reference for layout, copy, controls, interactions, flows and states. Design, deploy and validate the web behavior first. The direction is standard TypeScript. Inspect the actual shipped JS and `.mjs` too. The native implementation is a separate Zig client built with zgpui over the embedded Zig core. Optimize native rendering, input, OS integration and startup. Do not plan on zgpui via Wasm for the web or describe the two products as already equivalent.

* Start at [Your workspace](https://banian.ai/app/), distinct from the marketing page. Review the deployed experience first. Keep a reference screenshot and replay the same task at comparable desktop and compact sizes on Mac. Check focus, keyboard, pointer, motion preferences, loading, error and recovery states. Compare what happens after actions as well as pixels. Record each justified platform difference. Port product changes without unrelated redesigns.
* For first run, launch without arguments. Verify the bundled forest, dark center, cream italic heading, clear immediate open action, draggable title bar and readable privacy text at 1220 × 810 and 760 × 530. Check cancel, keyboard open, folder selection, offline use and reopen with a private test home. Never disturb an existing user session. The Mac opens a Git root and persists local edits. The browser offers tab-scoped files and remote options. Do not advertise unimplemented actions.
* For storage, replay the [same independent-copy example](README.md#storage-used-and-saved). Check the persistent summary, detail, keyboard access and agent state on every tab. Inspect empty, unknown, stale, real zero and repeated content. Verify a branch movement, edit, revert and second home. No sample numbers, cross-team totals, claims about physical storage or network fallback to fill missing data.

Web-first design and parity apply to shared productivity features. The planned multiplayer 3D world is native-only. There will be no browser game. Do not require browser engine support or count the game as missing web parity. Keep local-first requirements in effect. No game, engine decision or placeholder switch is in scope here.

## Decide locality for every feature

Before implementing, document the feature's mode, prerequisites, data crossing the device boundary, offline behavior and verification in the [feature matrix](README.md#local-first-acceptance-criteria). Default to operation on this machine whenever possible, without login, Banian account, relay, cloud sync or hosted service. Do not put optional remote initialization on a local path. State what really needs networking, which service receives what, whether Banian Cloud itself is needed and why. Make that clear before opt-in. Test disconnected success and remote failure independently.

Pairing with an agent on the same device must have a local path. Native uses explicit approval and a per-project capability. Keep it independent of the model provider, Git hosting and sync. A model client may send context off-device. Do not call it offline without verifying that configuration. Browser-local pairing is a requirement owned by the web app. Check what is actually deployed before claiming it works. Remote pairing or cloud collaboration is a separate opt-in, never a prerequisite. Do not implement the browser bridge in Hub as a side effect.

Preserve the [scope and sharing boundaries](README.md#copies-privacy-and-teams). CitC means a pinned shared source, lazy reads and private writes. Fork the visible state and export the difference. The Mac editor currently stores existing text replacements over local Git. It does not mount SFS. Never let a storage query change branch state, reveal paths to another workspace or trigger a fetch. Use aggregate `storage` for inspection. Keep owner-only actions and OS permissions separate from agent actions.

## Acceptance evidence

Use the [native component library](https://github.com/smithersai/banian/blob/main/desktop/COMPONENTS.md). Open the gallery with `--components` and check the same control in its real workflow. Keep preview examples offline and separate from live workspace data. Include states, keyboard and pointer checks in the same change as the component.

Explain errors in the user's terms. Distinguish known causes from unknown ones. Say what operation failed, whether work is retained when known and what the user can safely do next. Keep paths, credentials, raw provider errors and private content out of messages. Test recovery, including stale responses, transient read errors and rejected saves. Preserve unsaved text and never automatically retry mutations. Do not equate unavailable logical sizes with a failed database write.

Run the [independent test suites](README.md#verification) for the affected paths. Include a new invariant, failing counterexample or measured work budget when applicable. For UI work keep a real-repository smoke test, before/after evidence, matching browser reference and a reviewable build. State what was simulated, unavailable or intentionally different, including any hosted service that was not tested. No new game work belongs in this scope.
