# Grove for macOS

Open **Grove.app**, choose **Open repository**, and select the root of an existing Git working tree. The Code tab shows the selected commit, directories and README. Branch selection changes the view while your checkout stays put. Open a text file, choose **Edit**, save with ⌘S, then open **Changes** to review the private edit. Reopen the same repository to recover your view and saved work.

The app links the Zig core and includes a local CLI. There is no server to start. It reads Git commits and stores workspace state under `~/.grove` by default. Use a private absolute directory for `GROVE_HOME` when testing. An error about the data folder means Grove could not verify that it is private and belongs to you.

## Product reference

Use the shipping [web workspace](https://grovefs.org/app/) as the official UX reference. Design and validate there first, then compare the native app at matching sizes with screenshots and interaction checks. The browser product is moving toward TypeScript and currently ships JavaScript modules. Grove for Mac uses its own optimized Rust/GPUI views over Zig. Keep controls, copy, layout, states and behavior aligned except where capabilities differ. See the [Grove agent guide](../AGENTS.md).

On Mac, open a Git repository with the system picker. The app keeps saved private changes on this Mac. The browser works with tab data and offers a public repository option. A local Mac session has no sign-in or hosted dependency. Local agent pairing is optional. An agent's own model service may need a network and receive project context. Optional HTTPS Git sync sends committed changes to the selected origin. Private edits and local discussions stay in the workspace. Review the [feature matrix](../README.md#local-first-acceptance-criteria) before enabling remote features.

The [storage indicator](../README.md#storage-used-and-saved) compares file contents in this checkout's local branch views with equivalent full copies. Open it for exact bytes, the shared and single-view split and saved edit sizes. It estimates logical duplication avoided, without measuring physical disk. The app reads local Git and a private text overlay. It does not measure separate SFS copies. Use **Refresh** after outside Git changes.

Compare shared productivity flows with web. The future multiplayer 3D world is native-only and remains subject to local-first design. No browser game or browser-capable game engine is required. This build has no game or mode switch.

## Build and verify

The reference environment is an Apple silicon Mac with a graphical session, Metal, Xcode command line tools, Rust 1.100.0, GPUI 0.3.0, Git and the [Hub Zig toolchain](../../docs/zig.md). The native library and UI must target the same architecture. From the Hub repository root run

```sh
zig build grove
zig build test-grove
cd grove/desktop
cargo test --locked
./smoke.sh
./bundle.sh
open target/Grove.app
```

The smoke test needs Python 3, the Hub checkout and a local `main` branch. It uses a temporary private Grove home. It drives GPUI mouse and keyboard events on a hidden window, saves a private README edit and creates an issue. A separate CLI process checks persistence. The test also checks that the checkout README has the same SHA-256 before and after. It removes the temporary home on exit.

The app is locally ad-hoc signed. For a custom build, set `GROVE_LIB_DIR` to the directory containing `libgrove.a` and `GROVE_CLI` to the corresponding CLI executable. Pass a prebuilt desktop executable to `./bundle.sh` to skip the Cargo build. Launch the executable directly to open a particular repository or inspect timings.

```sh
GROVE_TRACE=1 target/Grove.app/Contents/MacOS/Grove --repo "$(cd ../.. && pwd -P)"
```

Trace events measure dispatch to UI response and the next frame callback. The smoke test separately reports the CPU time for an offscreen draw. Neither measures the display's physical presentation time.

## Workspace controls

Use ⌘O for another repository, ⌘F to filter a directory, ⌘R to refresh Git, Tab and Shift-Tab for focus, Escape to close a dialog and ⌘Return to submit a discussion. The README preview renders a subset of Markdown for up to 125 lines. Open the file for its source. Source and diff rows are virtualized. Large or binary files may have no text preview.

**Connect agent** opens a local, code-matched invitation. Give the generated command only to the intended agent. Verify its name and matching code before approval. The workspace shares navigation, drafts, private edits, discussions and runs with authorized clients. The Mac folder picker, clipboard and approval decisions stay with the human. **Disconnect** revokes the agent. The GUI reads run results and logs. Jobs are started with the CLI or API.

To update this development build, quit Grove and replace the app bundle with a build from the same revision as its core. Keep your Grove home when replacing or removing the app. Saved private edits and discussions live there. There is no automated migration or recovery from a deleted data folder.

The forest painting, sprout and app icon come from the [Grove site](https://github.com/smithersai/smithers/tree/f2509271a23c64c680032d37858da6509179dc61/packages/fs/site). They are bundled and available offline.
