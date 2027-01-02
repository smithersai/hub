import { describe, expect, it } from "vitest"
import type { TreeEntry } from "../src/Manifest.ts"
import { threeWayMergeTrees as merge } from "../src/Merge.ts"

const file = (path: string, version = "a", mode = 0o100644): TreeEntry =>
  ({ kind: "file", path, size: 1, mode, sha256: version.repeat(64) })
const dir = (path: string, mode = 0o40755): TreeEntry =>
  ({ kind: "dir", path, size: 0, mode, sha256: "0".repeat(64) })
const link = (path: string, target: string): TreeEntry =>
  ({ kind: "symlink", path, size: target.length, target, mode: 0o120777, sha256: "0".repeat(64) })
const clean = (...merged: TreeEntry[]) => ({ ok: true, conflicts: [], merged })
const base = file("guide")
const edited = file("guide", "b")
const executable = file("guide", "a", 0o100755)

describe("merging independent workspace changes", () => {
  it("keeps matching additions from separate snapshots just once", () => {
    expect(merge([], [edited], [{ ...edited }])).toEqual(clean(edited))
  })
  it("drops a file deleted in both workspaces", () => {
    expect(merge([base], [], [])).toEqual(clean())
  })
  it("deletion wins against a fresh copy of the unedited entry", () => {
    expect(merge([base], [], [{ ...base }])).toEqual(clean())
  })
  it("a mode-only change is an edit even when content is unchanged", () => {
    expect(merge([base], [base], [executable])).toEqual(clean(executable))
  })
  it("retargeting a link to a same-length destination remains visible", () => {
    const old = link("latest", "v1")
    const next = link("latest", "v2")
    expect(merge([old], [next], [old])).toEqual(clean(next))
  })
  it("retains an explicit empty directory added alongside an unrelated file", () => {
    expect(merge([], [dir("empty")], [base])).toEqual(clean(dir("empty"), base))
  })
  it("a directory permission edit combines with an edit to its child", () => {
    const old = [dir("src"), file("src/a")]
    const changed = dir("src", 0o40700)
    expect(merge(old, [changed, file("src/a")], [dir("src"), file("src/a", "b")]))
      .toEqual(clean(changed, file("src/a", "b")))
  })
  it("keeps an explicit parent after its last child is removed", () => {
    const old = [dir("src"), file("src/a")]
    expect(merge(old, old, [dir("src")])).toEqual(clean(dir("src")))
  })
  it("new descendants restore a deleted implicit parent directory", () => {
    const old = [dir("src")]
    expect(merge(old, [], [...old, file("src/new")])).toEqual(clean(dir("src"), file("src/new")))
  })
  it("independent deep additions share canonical parent directories", () => {
    expect(merge([], [file("src/lib/z")], [file("src/lib/a")]))
      .toEqual(clean(dir("src"), dir("src/lib"), file("src/lib/a"), file("src/lib/z")))
  })
  it("does not mistake a similar prefix for an ancestor", () => {
    expect(merge([], [file("app")], [file("apple/page")]))
      .toEqual(clean(file("app"), dir("apple"), file("apple/page")))
  })
  it("a directory-to-file replacement also removes unmodified descendants", () => {
    const old = [dir("guide"), file("guide/page")]
    expect(merge(old, [base], old)).toEqual(clean(base))
  })
  it("a file can become a directory populated by the changing side", () => {
    const next = [dir("guide"), file("guide/start")]
    expect(merge([base], [base], next)).toEqual(clean(...next))
  })
  it("two independent renames keep both destinations without resurrecting the source", () => {
    expect(merge([base], [file("a")], [file("b")])).toEqual(clean(file("a"), file("b")))
  })
  it("combines additions, edits and removals in one canonical result", () => {
    expect(merge([base, file("old")], [file("z"), edited, file("old")], [base, file("a")]))
      .toEqual(clean(file("a"), edited, file("z")))
  })
  it("does not reorder frozen caller arrays when sorting merge output", () => {
    const ours = Object.freeze([file("z"), file("a")])
    expect(merge([], ours, []).merged.map(e => e.path)).toEqual(["a", "z"])
    expect(ours.map(e => e.path)).toEqual(["z", "a"])
  })
})

describe("conflict reporting", () => {
  it("a permission change against deletion retains the edited side", () => {
    expect(merge([base], [executable], []).conflicts).toStrictEqual([
      { path: "guide", reason: "modify-delete", ours: executable, theirs: undefined }
    ])
  })
  it("a removed link versus a retarget exposes the new destination", () => {
    const next = link("latest", "v2")
    expect(merge([link("latest", "v1")], [], [next]).conflicts).toStrictEqual([
      { path: "latest", reason: "modify-delete", ours: undefined, theirs: next }
    ])
  })
  it("competing kind additions are add-add without a common base", () => {
    expect(merge([], [base], [dir("guide")]).conflicts).toEqual([
      { path: "guide", reason: "add-add", ours: base, theirs: dir("guide") }
    ])
  })
  it("a file edit versus a link replacement names both versions", () => {
    const target = link("guide", "docs")
    expect(merge([base], [edited], [target]).conflicts).toEqual([
      { path: "guide", reason: "type-conflict", ours: edited, theirs: target }
    ])
  })
  it("two replacements by links disagree on content rather than kind", () => {
    expect(merge([base], [link("guide", "a")], [link("guide", "b")]).conflicts[0]?.reason).toBe("modify-modify")
  })
  it("a mode edit and a content edit cannot silently overwrite each other", () => {
    expect(merge([base], [edited], [executable]).conflicts).toEqual([
      { path: "guide", reason: "modify-modify", ours: edited, theirs: executable }
    ])
  })
  it("different modes on an empty directory count as competing modifications", () => {
    expect(merge([dir("src")], [dir("src", 0o40700)], [dir("src", 0o40750)]).conflicts)
      .toMatchObject([{ path: "src", reason: "modify-modify" }])
  })
  it("a nested symlink cannot coexist with a newly added descendant", () => {
    const parent = link("a/b", "target")
    const child = file("a/b/c/d")
    expect(merge([], [parent], [child]).conflicts).toEqual([
      { path: "a/b", reason: "file-dir-conflict", ours: parent, theirs: child }
    ])
  })
  it("a file replacement reports a new child from the other workspace", () => {
    const folder = dir("guide")
    const child = file("guide/new")
    expect(merge([folder], [base], [folder, child]).conflicts)
      .toEqual([{ path: "guide", reason: "file-dir-conflict", ours: base, theirs: child }])
  })
  it("reports our new child and their blocking file when they replace the directory", () => {
    const folder = dir("guide")
    const child = file("guide/new")
    expect(merge([folder], [folder, child], [base])).toEqual({
      ok: false, merged: [],
      conflicts: [{ path: "guide", reason: "file-dir-conflict", ours: child, theirs: base }]
    })
  })
  it("each blocked child is reported in path order", () => {
    const result = merge([], [base], [file("guide/z"), file("guide/a")])
    expect(result.conflicts.map(c => c.theirs?.path)).toEqual(["guide/a", "guide/z"])
  })
  it("a direct parent conflict does not also produce a spurious structural conflict", () => {
    expect(merge([], [base], [dir("guide"), file("guide/new")]).conflicts)
      .toMatchObject([{ path: "guide", reason: "add-add" }])
  })
  it("reports independent path conflicts in lexical order regardless of input order", () => {
    const result = merge([base], [edited, file("a"), file("z")], [file("z", "c"), file("a", "b")])
    expect(result.conflicts.map(c => [c.path, c.reason])).toEqual([
      ["a", "add-add"], ["guide", "modify-delete"], ["z", "add-add"]
    ])
  })
  it("retains structural conflicts alongside direct content conflicts", () => {
    const result = merge([base], [edited, file("folder")], [executable, file("folder/a")])
    expect(result.conflicts.map(c => c.reason).sort()).toEqual(["file-dir-conflict", "modify-modify"])
  })
  it("a conflict rules out publishing even unrelated clean results", () => {
    expect(merge([base], [edited, file("a")], [executable, file("z")]))
      .toMatchObject({ ok: false, merged: [], conflicts: [{ path: "guide" }] })
  })
})

describe("compatibility of simultaneous edits", () => {
  it("accepts exactly the triples with a consistent assignment preserving both sets of edits", () => {
    // A slot's possible values are shared only within the model. The merge receives fresh copies.
    type Slot = TreeEntry | undefined
    type Tree = readonly [Slot, Slot, Slot]
    const trees: Tree[] = []
    const blocks = (entry: Slot) => entry !== undefined && entry.kind !== "dir"
    const roots = [undefined, dir("p"), dir("p", 0o40700), file("p"), link("p", "x")]
    const middles = [undefined, dir("p/q"), file("p/q"), link("p/q", "y")]
    const leaves = [undefined, file("p/q/r"), file("p/q/r", "b"), link("p/q/r", "z")]
    for (const root of roots) {
      for (const mid of middles) {
        for (const leaf of leaves) {
          if (blocks(root) && (mid || leaf)) continue
          if (blocks(mid) && leaf) continue
          trees.push([root, mid, leaf])
        }
      }
    }
    expect(trees).toHaveLength(32)
    const snapshot = (tree: Tree) => tree.flatMap(entry => (entry ? [{ ...entry }] : []))
    const complete = ([root, mid, leaf]: Tree) =>
      snapshot([root ?? (mid || leaf ? dir("p") : undefined), mid ?? (leaf ? dir("p/q") : undefined), leaf])

    // Search all valid candidate trees, including those with implicit directories.
    // An edit fixes its slot (even a deletion). Untouched slots retain the base value.
    const check = (before: Tree, ours: Tree, theirs: Tree) => {
      const witness = trees.find(candidate =>
        candidate.every(
          (value, i) =>
            (ours[i] === before[i] || value === ours[i]) &&
            (theirs[i] === before[i] || value === theirs[i]) &&
            (ours[i] !== before[i] || theirs[i] !== before[i] || value === before[i])
        )
      )
      const result = merge(snapshot(before), snapshot(ours), snapshot(theirs))
      const context = `base=${trees.indexOf(before)}, ours=${trees.indexOf(ours)}, theirs=${trees.indexOf(theirs)}`
      expect([result.ok, result.merged, result.conflicts.length > 0], context).toStrictEqual(
        witness ? [true, complete(witness), false] : [false, [], true]
      )
    }
    for (const before of trees) {
      for (const ours of trees) {
        for (const theirs of trees) check(before, ours, theirs)
      }
    }
  })

  it("reports a modified old child once and every new descendant blocked by the same replacement", () => {
    const folder = dir("pkg", 0o40700)
    const replacement = link("pkg", "archive")
    const changed = file("pkg/old", "b")
    const sub = dir("pkg/new")
    const added = file("pkg/new/item")
    expect(merge([folder, file("pkg/old")], [replacement], [added, changed, sub, folder])).toStrictEqual({
      ok: false,
      merged: [],
      conflicts: [
        { path: "pkg/old", reason: "modify-delete", ours: undefined, theirs: changed },
        { path: "pkg", reason: "file-dir-conflict", ours: replacement, theirs: sub },
        { path: "pkg", reason: "file-dir-conflict", ours: replacement, theirs: added }
      ]
    })
  })
})
