import { applyManifestDelta, decodeSfs1Manifest, encodeSfs1Manifest, type ManifestDeltaEntry } from "../dist/esm/Manifest.js"
import { threeWayMergeTrees } from "../dist/esm/Merge.js"
import { branchRevAfter, branchRevKey, pairTrees } from "../dist/esm/internal/fsModel.js"

/** Build fixtures once, outside the timed operations. */
export function snapshotWorkloads(): ReadonlyArray<readonly [string, () => void]> {
  const edits: ManifestDeltaEntry[] = Array.from({ length: 1000 }, (_, i) => ({
    op: "symlink", path: `docs/section-${i % 20}/page-${i}`, target: "edition/文-" + i
  }))
  const base = applyManifestDelta([], edits)
  const data = encodeSfs1Manifest(base)
  const revise = (offset: number, target: string) =>
    applyManifestDelta(base, edits.filter((_, i) => i % 10 === offset).map(e => ({ ...e, target })))
  const ours = revise(0, "ours")
  const theirs = revise(1, "theirs")
  const conflicting = revise(0, "other")
  const prune: ManifestDeltaEntry[] = [{ op: "tombstone", path: "docs/section-5" }]
  const before = Array.from({ length: 2000 }, (_, i) => ({
    name: "entry-" + String(i).padStart(5, "0"), mode: 0o100644, oid: String(i)
  }))
  const after = before.filter((_, i) => i % 5 !== 0)
  const revisions = before.map((e, i) => branchRevKey("demo/docs", i, e.name))
  const cursor = branchRevAfter("demo/docs", 1899)

  return [
    ["apply_snapshot_1000_links", () => {
      if (applyManifestDelta([], edits).length !== 1021) throw new Error("missing parents")
    }],
    ["remove_snapshot_section", () => {
      if (applyManifestDelta(base, prune).length !== 970) throw new Error("incomplete removal")
    }],
    ["merge_disjoint_link_edits", () => {
      if (!threeWayMergeTrees(base, ours, theirs).ok) throw new Error("unexpected overlap")
    }],
    ["collect_conflicting_link_edits", () => {
      if (threeWayMergeTrees(base, ours, conflicting).conflicts.length !== 100) throw new Error("missing conflict")
    }],
    ["encode_multilingual_snapshot", () => {
      if (encodeSfs1Manifest(base).length !== data.length) throw new Error("incomplete encoding")
    }],
    ["decode_multilingual_snapshot", () => {
      if (decodeSfs1Manifest(data).length !== base.length) throw new Error("incomplete decoding")
    }],
    ["pair_sparse_tree_2000", () => {
      if (pairTrees(before, after).length !== before.length) throw new Error("missing changes")
    }],
    ["list_branch_revisions_2000", () => {
      if (revisions.filter(key => key > cursor).length !== 100) throw new Error("unexpected revisions")
    }]
  ]
}
