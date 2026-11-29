/**
 * Pure 3-way tree merge for stacked changeset rebasing.
 *
 * Given (base, targetMain, stackHead), merges every path deterministically:
 * - Only one side changed -> take the changed side cleanly.
 * - Both sides made identical change (same kind/mode/sha256/target) -> clean merge.
 * - Both sides made different changes to the same path -> report explicit conflict (never silent overwrite).
 */
import { canonicalizeTreeEntries, type TreeEntry } from "./Manifest.ts"

export interface TreeMergeResult {
  readonly ok: boolean
  readonly merged: ReadonlyArray<TreeEntry>
  readonly conflicts: ReadonlyArray<string>
}

function sameEntry(a: TreeEntry | undefined, b: TreeEntry | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined) return false
  return (
    a.kind === b.kind &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    (a.target ?? "") === (b.target ?? "")
  )
}

export function threeWayMergeTrees(
  base: ReadonlyArray<TreeEntry>,
  oursMain: ReadonlyArray<TreeEntry>,
  theirsStack: ReadonlyArray<TreeEntry>
): TreeMergeResult {
  const baseMap = new Map<string, TreeEntry>()
  const oursMap = new Map<string, TreeEntry>()
  const theirsMap = new Map<string, TreeEntry>()
  const allPaths = new Set<string>()

  for (const e of base) {
    if (e.kind === "dir") continue
    baseMap.set(e.path, e)
    allPaths.add(e.path)
  }
  for (const e of oursMain) {
    if (e.kind === "dir") continue
    oursMap.set(e.path, e)
    allPaths.add(e.path)
  }
  for (const e of theirsStack) {
    if (e.kind === "dir") continue
    theirsMap.set(e.path, e)
    allPaths.add(e.path)
  }

  const merged: TreeEntry[] = []
  const conflicts: string[] = []

  for (const path of Array.from(allPaths).sort()) {
    const b = baseMap.get(path)
    const o = oursMap.get(path)
    const t = theirsMap.get(path)

    if (sameEntry(o, t)) {
      if (o !== undefined) merged.push(o)
      continue
    }
    if (sameEntry(b, o)) {
      // Main unchanged; take stack change
      if (t !== undefined) merged.push(t)
      continue
    }
    if (sameEntry(b, t)) {
      // Stack unchanged; keep main change
      if (o !== undefined) merged.push(o)
      continue
    }
    // Divergent modifications / add-add / modify-delete conflict
    conflicts.push(path)
  }

  return {
    ok: conflicts.length === 0,
    merged: canonicalizeTreeEntries(merged),
    conflicts
  }
}
