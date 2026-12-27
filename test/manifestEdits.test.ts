import { describe, expect, it } from "vitest"
import {
  applyManifestDelta, canonicalizeTreeEntries, decodeSfs1Manifest, encodeSfs1Manifest,
  type ManifestDeltaEntry as Edit, type TreeEntry
} from "../src/Manifest.ts"

const put = (path: string, size = 5): Edit => ({ op: "put", path, size, sha256: "a".repeat(64) })
const dir = (path: string, mode?: number): Edit => ({ op: "mkdir", path, mode })
const link = (path: string, target: string): Edit => ({ op: "symlink", path, target })
const drop = (path: string): Edit => ({ op: "tombstone", path })
const tree = (...edits: Edit[]) => applyManifestDelta([], edits)
const paths = (entries: readonly TreeEntry[]) => entries.map(e => e.path)
const original = tree(put("src/a"), put("src/lib/b"), dir("tmp"), link("current", "src"))

describe("manifest edit sequences", () => {
  it("a nested put creates every missing directory exactly once", () => {
    expect(tree(put("a/b/c"), put("a/b/d")).map(e => [e.path, e.kind]))
      .toEqual([["a", "dir"], ["a/b", "dir"], ["a/b/c", "file"], ["a/b/d", "file"]])
  })
  it("an implicit parent keeps permissions set by a later mkdir", () => {
    expect(tree(put("a/b"), dir("a", 0o750))[0]?.mode).toBe(0o40750)
  })
  it("an explicit parent permission change does not prune contents", () => {
    const updated = applyManifestDelta(original, [dir("src", 0o700)])
    expect(paths(updated)).toEqual(paths(original))
    expect(updated.find(e => e.path === "src")?.mode).toBe(0o40700)
  })
  it("a file put after a link drops the link target", () => {
    const [result] = tree(link("current", "src"), put("current"))
    expect(result).toMatchObject({ kind: "file", mode: 0o100644, size: 5 })
    expect(result).not.toHaveProperty("target")
  })
  it("a directory replacing a file resets its size and mode", () => {
    expect(tree(put("a"), dir("a"), put("a/new"))[0]).toMatchObject({ kind: "dir", mode: 0o40755, size: 0 })
  })
  it("a link can become a folder and receive a child in the same batch", () => {
    const result = tree(link("a", "b"), dir("a"), link("a/next", "item"))
    expect(result[0]).not.toHaveProperty("target")
    expect(result[1]).toMatchObject({ path: "a/next", target: "item" })
  })
  it("replacing a directory with a link forgets all nested levels", () => {
    const result = applyManifestDelta(original, [link("src", "archive")])
    expect(paths(result)).toEqual(["current", "src", "tmp"])
    expect(result[1]).toMatchObject({ kind: "symlink", target: "archive" })
  })
  it("replacing a subtree never removes names that merely share its prefix", () => {
    expect(paths(applyManifestDelta(tree(put("a/b"), put("ab/c"), put("a.txt")), [put("a")]))).toEqual(["a", "a.txt", "ab", "ab/c"])
  })
  it("a tombstone removes descendants even before their parents are synthesized", () => {
    expect(tree(put("a/b/c"), drop("a"))).toEqual([])
  })
  it("deleting a nested directory retains its explicit ancestor", () => {
    expect(paths(applyManifestDelta(original, [drop("src/lib")]))).toEqual(["current", "src", "src/a", "tmp"])
  })
  it("deleting a link leaves its destination intact", () => {
    expect(paths(applyManifestDelta(original, [drop("current")]))).toEqual(["src", "src/a", "src/lib", "src/lib/b", "tmp"])
  })
  it("deleting the same absent path twice is a no-op", () => {
    expect(applyManifestDelta(original, [drop("missing"), drop("missing")])).toEqual(original)
  })
  it("rebuilding after a tombstone restores only the specified children", () => {
    expect(paths(applyManifestDelta(original, [drop("src"), put("src/new")]))).toEqual(["current", "src", "src/new", "tmp"])
  })
  it("recreating a pruned folder does not resurrect its former children", () => {
    expect(paths(applyManifestDelta(original, [put("src"), dir("src")]))).toEqual(["current", "src", "tmp"])
  })
  it("the final normalized edit wins across alternate slash spellings", () => {
    expect(tree(put("/src/page/", 2), put("src/page", 9))).toMatchObject([{ path: "src" }, { path: "src/page", size: 9 }])
  })
  it("a normalized tombstone also applies to canonical base paths", () => {
    expect(paths(applyManifestDelta(original, [drop("/src/")]))).toEqual(["current", "tmp"])
  })
  it("a fresh file update defaults to a nonexecutable regular file", () => {
    expect(tree({ ...put("command"), mode: 0o755 }, put("command"))[0]?.mode).toBe(0o100644)
  })
  it("a zero-length file can omit its size", () => {
    expect(tree({ op: "put", path: "empty", sha256: "a".repeat(64) })[0]?.size).toBe(0)
  })
  it("link lengths count encoded bytes after a Unicode retarget", () => {
    expect(tree(link("a", "x"), link("a", "文/🌱"))[0]).toMatchObject({ size: 8, target: "文/🌱" })
  })
  it("a custom link mode retains its file kind", () => {
    expect(tree({ ...link("latest", "docs"), mode: 0o750 })[0]?.mode).toBe(0o120750)
  })
  it("a batch that edits and removes a subtree leaves the base snapshot unchanged", () => {
    const before = structuredClone(original)
    applyManifestDelta(original, [put("src/a", 9), drop("src")])
    expect(original).toEqual(before)
  })
})

describe("canonical snapshot encoding", () => {
  const roundTrip = (entries: readonly TreeEntry[]) => decodeSfs1Manifest(encodeSfs1Manifest(entries))
  it("canonicalizing unordered paths does not reorder the original array", () => {
    const reversed = [...original].reverse()
    expect(canonicalizeTreeEntries(reversed)).toEqual(original)
    expect(reversed[0]?.path).toBe("tmp")
  })
  it("canonicalization uses the final declaration for duplicate normalized paths", () => {
    const [a] = tree(put("a"))
    const [b] = tree(link("a", "target"))
    expect(canonicalizeTreeEntries([{ ...a!, path: "/a/" }, b!])).toEqual([b])
  })
  it("directory permissions preserve special permission bits", () => {
    expect(roundTrip(tree(dir("team", 0o2770)))[0]?.mode).toBe(0o42770)
  })
  it("an empty workspace encodes only the fixed header", () => {
    const data = encodeSfs1Manifest([])
    expect(data.byteLength).toBe(16)
    expect(decodeSfs1Manifest(data)).toEqual([])
  })
  it("the entry count includes synthetic ancestors", () => {
    const data = encodeSfs1Manifest([tree(put("a/b/c"))[2]!])
    expect(new DataView(data.buffer, data.byteOffset).getUint32(8, true)).toBe(3)
  })
  it("logical file sizes larger than 32 bits survive the binary format", () => {
    const entries = tree(put("large", 2 ** 40 + 29))
    expect(roundTrip(entries)).toEqual(entries)
  })
  it("canonical bytes do not depend on the order of input entries", () => {
    expect(encodeSfs1Manifest([...original].reverse())).toEqual(encodeSfs1Manifest(original))
  })
  it("decodes a manifest from an offset within a larger buffer", () => {
    const data = encodeSfs1Manifest(original)
    const packet = new Uint8Array(data.length + 19)
    packet.set(data, 7)
    expect(decodeSfs1Manifest(packet.subarray(7, 7 + data.length))).toEqual(original)
  })
  it("composed and decomposed names remain separate across a round trip", () => {
    const entries = tree(put("café"), put("cafe\u0301"), link("notes/索引", "文 🌊"))
    expect(roundTrip(entries)).toEqual(entries)
  })
})
