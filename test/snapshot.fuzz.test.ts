import { expect, it } from "vitest"
import {
  applyManifestDelta, canonicalizeTreeEntries, decodeSfs1Manifest, encodeSfs1Manifest,
  type ManifestDeltaEntry, type TreeEntry
} from "../src/Manifest.ts"
import { threeWayMergeTrees } from "../src/Merge.ts"
import { branchRevAfter, branchRevKey, groupBySize, pairTrees } from "../src/internal/fsModel.ts"

const seed = Number(process.env["FUZZ_SEED"] ?? process.env["HUB_FUZZ_SEED"] ?? 43217)
const runs = Number(process.env["FUZZ_RUNS"] ?? 100)
function generate(check: (int: (max: number) => number) => void) {
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(runs) || runs < 1) throw new Error("invalid generation settings")
  let state = seed >>> 0
  const int = (max: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * max)
  }
  for (let i = 0; i < runs; i++) {
    try {
      check(int)
    } catch (cause) {
      throw new Error(`FUZZ_SEED=${seed} case=${i}`, { cause })
    }
  }
}

function edits(int: (max: number) => number, root: string): ManifestDeltaEntry[] {
  return Array.from({ length: 1 + int(24) }, () => {
    const path = `${root}/group-${int(5)}/page-${int(8)}`
    switch (int(4)) {
      case 0: return { path, op: "mkdir", mode: int(2) ? 0o750 : 0o755 }
      case 1: return { path, op: "symlink", target: "文-" + int(80) }
      case 2: return { path, op: "tombstone" }
      default: return { path, op: "put", sha256: "a".repeat(64), size: int(5000) }
    }
  })
}

it("canonical generation is stable after reordering a snapshot and applying no edits", () => {
  generate(int => {
    const base = applyManifestDelta([], edits(int, "pages"))
    expect(canonicalizeTreeEntries([...base].reverse())).toEqual(base)
    expect(applyManifestDelta(base, [])).toEqual(base)
  })
})
it("mixed snapshots round-trip through SFS1 with all metadata intact", () => {
  generate(int => {
    const base = applyManifestDelta([], edits(int, "文"))
    expect(decodeSfs1Manifest(encodeSfs1Manifest(base))).toEqual(base)
  })
})
it("disjoint workspace edits commute and match direct composition", () => {
  generate(int => {
    const base = applyManifestDelta([], edits(int, "shared"))
    const left = edits(int, "a")
    const right = edits(int, "b")
    const ours = applyManifestDelta(base, left)
    const theirs = applyManifestDelta(base, right)
    const combined = applyManifestDelta(base, [...left, ...right])
    expect(threeWayMergeTrees(base, ours, theirs)).toEqual({ ok: true, merged: combined, conflicts: [] })
    expect(threeWayMergeTrees(base, theirs, ours).merged).toEqual(combined)
  })
})
it("keeps the exact blocking path and swaps both sides of every structural conflict", () => {
  generate(int => {
    const path = Array.from({ length: 2 + int(4) }, () => `文-é-${int(100)}`).join("/")
    const base = applyManifestDelta([], [{ op: "mkdir", path }])
    const children = applyManifestDelta(base, [
      { op: "put", path: path + "/leaf", sha256: "a".repeat(64), size: int(4096) },
      { op: "symlink", path: path + "/sub/link", target: "文-" + int(100) }
    ])
    // Include the newly materialized intermediate directory in the expected order.
    const blocked = children.filter(e => e.path.startsWith(path + "/"))
    expect(blocked).toHaveLength(3)
    for (const kind of ["file", "symlink"] as const) {
      const replacement = applyManifestDelta([], [kind === "file"
        ? { op: "put", path, sha256: "b".repeat(64), size: int(4096) }
        : { op: "symlink", path, target: "next-" + int(100) }])
      const parent = replacement.find(e => e.path === path)!
      expect(parent.kind).toBe(kind)
      const conflict = (ours: TreeEntry, theirs: TreeEntry) => ({ path, reason: "file-dir-conflict", ours, theirs })
      const reversed = [...children].reverse()
      expect(threeWayMergeTrees(base, replacement, reversed)).toEqual({
        ok: false, merged: [], conflicts: blocked.map(child => conflict(parent, child))
      })
      expect(threeWayMergeTrees(base, reversed, replacement)).toEqual({
        ok: false, merged: [], conflicts: blocked.map(child => conflict(child, parent))
      })
    }
  })
})
it("a shared snapshot always wins over a different common ancestor", () => {
  generate(int => {
    const base = applyManifestDelta([], edits(int, "docs"))
    const changed = applyManifestDelta(base, edits(int, "docs"))
    expect(threeWayMergeTrees(base, changed, structuredClone(changed)).merged).toEqual(changed)
  })
})
it("replaying a leaf-only batch is idempotent on a canonical base", () => {
  generate(int => {
    const batch = edits(int, "app")
    const result = applyManifestDelta([], batch)
    expect(applyManifestDelta(result, batch)).toEqual(result)
  })
})
it("independent link targets conflict exactly where both diverged", () => {
  generate(int => {
    const tree = (values: number[]) => applyManifestDelta([], values.map((v, i) => ({
      op: "symlink", path: "link-" + i, target: "rev-" + v
    })))
    const count = 1 + int(22)
    const base = Array.from({ length: count }, () => int(4))
    const left = base.map(() => int(4))
    const right = base.map(() => int(4))
    const expected = base.flatMap((v, i) => v !== left[i] && v !== right[i] && left[i] !== right[i] ? ["link-" + i] : []).sort()
    const result = threeWayMergeTrees(tree(base), tree(left), tree(right))
    expect(result.conflicts.map(c => c.path)).toEqual(expected)
    expect(result.ok).toBe(expected.length === 0)
  })
})
it("pairing preserves each ordered input when missing records are projected out", () => {
  generate(int => {
    const side = () => Array.from({ length: 24 }, (_, i) => ({
      name: "file-" + String(i).padStart(2, "0"), mode: int(2) ? 0o100644 : 0o040000, oid: String(int(10))
    })).filter(() => int(2))
    const before = side()
    const after = side()
    const pairs = pairTrees(before, after)
    expect(pairs.flatMap(p => p.from ? [p.from] : [])).toEqual(before)
    expect(pairs.flatMap(p => p.to ? [p.to] : [])).toEqual(after)
  })
})
it("revision cursor filtering agrees with the numeric timeline", () => {
  generate(int => {
    const start = int(1_000_000)
    const since = start + int(24)
    const revisions = Array.from({ length: 24 }, (_, i) => start + i)
    const keys = revisions.filter(r => branchRevKey("demo/doc", r, "draft/" + int(99)) > branchRevAfter("demo/doc", since))
    expect(keys).toEqual(revisions.filter(r => r > since))
  })
})
it("grouping preserves order and only oversized singletons can exceed the budget", () => {
  generate(int => {
    const sizes = Array.from({ length: int(40) }, () => 1 + int(40))
    const budget = 1 + int(65)
    const groups = groupBySize(sizes, n => n, budget)
    expect(groups.flat()).toEqual(sizes)
    expect(groups.every(group => group.length === 1 || group.reduce((a, b) => a + b, 0) <= budget)).toBe(true)
  })
})
