# Grove native component library

From a local build in `grove/desktop`, open the gallery in its own process. No project, account, agent, model, sync or network is required.

```sh
open -n target/Grove.app --args --components
```

For development, build `zig build grove` from the Hub root, then use `cargo run --locked -- --components` from this directory. The gallery is part of the same executable as the product. Ordinary launch opens **Your workspace**. A gallery process skips project initialization and sends example actions only to an in-memory model. Closing it drops the examples. Never put private content into gallery fixtures. The sample storage breakdown is explicitly illustrative. Get real totals from an open repository.

## Walkthrough and screen inventory

The [web gallery](https://grovefs.org/components/) and its [control inventory](https://github.com/smithersai/smithers/blob/edd926102938868080350ca267495a32b052d86c/packages/fs/site/CONTROLS.md) define the shared patterns. The Mac preview groups them into seven keyboard-addressable sections. Storage is under Feedback. Navigation appears in the gallery itself and in Workspace. The public GitHub importer remains browser-only. The review and sort examples exercise component states without adding those workflows to the app.

Use ⌘1 through ⌘7 or select a section. Move between controls with Tab and Shift-Tab, press Return to activate a focused button and use Escape to dismiss a layer. Scroll for more examples at small sizes.

| Section | Try it | Shared primitives and product use |
| --- | --- | --- |
| 1 · Foundations | Inspect color values, type sizes and the icon shelf | [Theme](src/theme.rs), [artwork](src/assets.rs) and [examples](src/basics.rs). The workspace uses a forest backdrop, pine panels, cream text, serif headings and monospaced paths, code and byte counts. |
| 2 · Actions | Start a sample review, enable approval and switch icon actions | `control`, `leaf_action`, `leaf_face` and `button` serve the folder picker, agent connection, forms and toolbar. `icon_action` demonstrates a labeled icon-only target. Sample approval has no repository effect. |
| 3 · Fields | Filter icons, try a two-character title, then enter a longer one and a multiline note | [Field](src/input.rs) handles text, input methods, selection and caret drawing. `field` supplies the shell shared by directory search, the editor, issues and chat. The example length limit is local to this page. |
| 4 · Choices | Toggle file preferences, change the radio group and expand the explanation. In the sort menu, try Up, Down, Home and End. Return selects and Escape cancels. | [Choice controls](src/choices.rs) expose checkbox, switch, radio, selector, menu and disclosure examples. The disabled option has no action. These preferences last only for the example. |
| 5 · Layers | Hover or pin a hint, open and dismiss a dialog, then change the popover setting | [Layers](src/choices.rs) include tooltip, popover, dialog and the shared scrim used by [workspace dialogs](src/views.rs). Production dialogs include branch selection, storage, agent consent, edit, issue and run details. |
| 6 · Workspace | Navigate into notes, return to the parent, expand a file and select Changes | [Repository](src/repository.rs) renders file rows for both the real tree and this small example. `panel`, `bar`, `badge`, `blank` and tab controls also appear in [discussions and runs](src/discussions.rs). Keep production virtualization for long lists. |
| 7 · Feedback | Retry or dismiss the sample failure, finish loading and expand the illustrative storage figures. **Cycle sizes** switches between shared, zero and unavailable content. | [Feedback examples](src/workspace_kit.rs) use the real alert, storage summary, detailed accounting and empty-state components. A progress track demonstrates a known fraction. Live totals always come from the core. |

## Building a control

- Start with the [web workspace](https://grovefs.org/app/) and its deployed components. Review the intended interaction and states there first. Use [the parity checklist](../AGENTS.md) for Mac. Preserve native focus, selection, system dialogs and keyboard behavior. Do not add a public Git import field to a picker that supports only local Git roots.
- Use the named colors, `SERIF`, `MONO`, `heading`, `strong`, `note`, `row` and `col` from the theme. Keep primary actions visually distinct. The leaf and twig are bundled illustrations. Provide a readable fallback and keep the hit region fixed. Prefer instantaneous visual feedback with no motion dependency, animation loop or flashing. Check reduced motion, contrast, focus and pointer states.
- Pass a stable element ID, an accessible name and an explicit action to each control. Include state in the name or accessibility properties. Explain unavailable actions in text. Keep labels visible when icons or colors are absent. Express failure and recovery in words. Avoid blocking the render thread for data access.
- Give production controls the same authorized actions as their CLI or agent equivalents where applicable. Keep OS pickers, clipboard and approval under user control. Pass `demo(key)` for gallery actions. Register transitions in [Gallery](src/gallery.rs), keep example effects in memory and add a deterministic state test. Share render functions, including validation and empty states, with production views.

## Verification

Run `cargo test --locked` and `./smoke.sh` on Mac. The latter uses hidden GPUI windows, a capture build and a disposable Grove home. Verify normal launch separately from the gallery. Exercise a real checkout, compare browser and Mac at 1220 × 810 and 760 × 530, and record any platform differences. Check keyboard and pointer activation, text selection, dismissal, focus, errors, recovery and VoiceOver. For a single page in a capture build, set `GROVE_CAPTURE` to a private output PNG path and `GROVE_PAGE` to a zero-based index from 0 through 6, then run the executable with `--components`. Set `GROVE_COMPACT=1` for the smaller size. These flags are excluded from normal builds.
