# Grove for macOS

Open **Grove.app**, use **Choose a folder**, and select the root of an existing Git working tree. The Code tab shows the selected commit, directories and README. Branch selection changes the view while your checkout stays put. Open a text file, choose **Edit**, save with ⌘S, then open **Changes** to review the private edit. Reopen the same repository to recover your view and saved work.

The app links the Zig core and includes a local CLI. There is no server to start. It reads Git commits and stores workspace state under `~/.grove` by default. Use a private absolute directory for `GROVE_HOME` when testing. An error about the data folder means Grove could not verify that it is private and belongs to you.

## Product reference

Browse the [interactive component library](COMPONENTS.md) with `open -n target/Grove.app --args --components`. All seven sections work offline with in-memory examples. The preview leaves the current project and normal launch unchanged.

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

Launch without arguments for **Your workspace**. Choose a local Git root with the primary action or ⌘O. The browser also offers a public GitHub import inside **Advanced**. The Mac picker accepts only an existing local checkout, so it has no disclosure for other import methods. An explicit `--repo /absolute/path` skips the welcome screen. Native pairing becomes available after choosing a project because access is scoped to that project.

Choose the local file totals or press ⇧⌘U outside a text field for the storage breakdown. An empty project and an unknown size look different. When sizes are unavailable the project can still work. The **Refresh** control checks Git again after changes outside Grove.

### Recovery

A local database failure affects workspace operations independently of the size comparison. Check free space, permissions or drive availability when the message identifies that cause. Keep the data directory intact. When a background read fails in an open workspace, Grove attempts up to five fresh reads with increasing delays. It never resubmits a rejected edit. If a save fails, copy unsaved text somewhere private before reloading with ⌘R. Check the current revision before saving again. Export existing saved changes before resolving a stale base.

Run `python3 -Bu zig/check_grove_storage.py recovery` at the repository root to exercise database access failure, damage, rollback and recovery on disposable fixtures. Mac tests use a capture-only folder selection stub. A normal build always uses the OS picker.

### Shortcuts

Use ⌘O for another repository, ⌘F to filter a directory, ⌘R to refresh Git, Tab and Shift-Tab for focus, Escape to close a dialog and ⌘Return to submit a discussion. The README preview renders a subset of Markdown for up to 125 lines. Open the file for its source. Source and diff rows are virtualized. Large or binary files may have no text preview.

**Connect agent** opens a local, code-matched invitation. Give the generated command only to the intended agent. Verify its name and matching code before approval. The workspace shares navigation, drafts, private edits, discussions and runs with authorized clients. The Mac folder picker, clipboard and approval decisions stay with the human. **Disconnect** revokes the agent. The GUI reads run results and logs. Jobs are started with the CLI or API.

To update this development build, quit Grove and replace the app bundle with a build from the same revision as its core. Keep your Grove home when replacing or removing the app. Saved private edits and discussions live there. There is no automated migration or recovery from a deleted data folder.

The forest painting, sprout and app icon come from the [Grove site](https://github.com/smithersai/smithers/tree/f2509271a23c64c680032d37858da6509179dc61/packages/fs/site). They are bundled and available offline.
The primary action uses the site's [illustrated button](https://github.com/smithersai/smithers/tree/06e33a1861919b1a626264226e09eb6f228d87d8/packages/fs/site) with bundled leaf and twig SVGs. The hit area stays fixed while the artwork responds to hover. There is no animation loop.

Newsreader regular and italic come from the [same web fonts](https://github.com/smithersai/smithers/tree/edd926102938868080350ca267495a32b052d86c/apps/factory-site/fonts). To regenerate the embedded TrueType files, decompress the two Latin standard WOFF2 files with FontTools, preserving timestamps and variation axes. Keep [the license](assets/Newsreader-OFL.txt) in the bundle. The app registers the fonts in process, with Georgia as a fallback. Native controls use the macOS system font and code uses Menlo. The web uses Geist and Geist Mono.

The hidden smoke test also drives the gallery with no repository, verifies that no Grove data directory is created, then checks a rejected subfolder followed by a successful root selection in a separate process. It substitutes the picker result only in capture builds. A separate Rust worker test holds the private directory away for a poll and restores access, checking the saved work without replaying the write.
