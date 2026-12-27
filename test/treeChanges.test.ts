import { describe, expect, it } from "vitest"
import {
  entryBytes, encodeListing, entryKind, fileOf, folderOf, groupBySize,
  isCarried, mergeStep, pairTrees, type ListedEntry
} from "../src/internal/fsModel.ts"
import { MODE_FILE, MODE_SUBMODULE, MODE_SYMLINK, MODE_TREE } from "../src/internal/gitObject.ts"

const item = (name: string, mode = MODE_FILE, oid = "old") => ({ name, mode, oid })
const file = item("app")
const folder = item("app", MODE_TREE)
const link = item("app", MODE_SYMLINK)
const submodule = item("app", MODE_SUBMODULE)
const executable = item("app", 0o100755)

describe("pairing tree changes", () => {
  it("an initial snapshot reports all entries on the destination only", () => {
    expect(pairTrees([], [file, item("z")]).map(p => [p.from, p.to])).toEqual([[undefined, file], [undefined, item("z")]])
  })
  it("a removed directory retains a slash in its comparison key only", () => {
    expect(pairTrees([folder], [])).toStrictEqual([{ key: "app/", name: "app", from: folder, to: undefined }])
  })
  it("unchanged entries remain available when walking a diff", () => {
    expect(pairTrees([file], [{ ...file }])).toEqual([{ name: "app", key: "app", from: file, to: file }])
  })
  it("a rename with the same content is a deletion plus an addition", () => {
    expect(pairTrees([file], [item("new")]).map(p => [p.from?.name, p.to?.name]))
      .toEqual([["app", undefined], [undefined, "new"]])
  })
  it("matching file names with different identities form one modified pair", () => {
    const next = item("app", MODE_FILE, "new")
    expect(pairTrees([file], [next])).toMatchObject([{ from: file, to: next }])
  })
  it("file-to-folder replacement splits the two names around punctuation", () => {
    const sibling = item("app.txt")
    expect(pairTrees([file, sibling], [sibling, folder]).map(p => [p.key, p.from?.mode, p.to?.mode]))
      .toEqual([["app", MODE_FILE, undefined], ["app.txt", MODE_FILE, MODE_FILE], ["app/", undefined, MODE_TREE]])
  })
  it("folder-to-file replacement emits the incoming file before the retired folder", () => {
    expect(pairTrees([folder], [file]).map(p => [p.key, p.from, p.to]))
      .toEqual([["app", undefined, file], ["app/", folder, undefined]])
  })
  it("directory to directory changes pair by the directory comparison key", () => {
    const next = item("app", MODE_TREE, "next")
    expect(pairTrees([folder], [next])).toEqual([{ name: "app", key: "app/", from: folder, to: next }])
  })
  it("file and symlink of one name form a single type transition", () => {
    expect(pairTrees([file], [link])).toEqual([{ key: "app", name: "app", from: file, to: link }])
  })
  it("a submodule occupies a leaf position rather than a directory position", () => {
    expect(pairTrees([submodule], [item("app.txt")]).map(p => p.key)).toEqual(["app", "app.txt"])
    expect(fileOf(submodule)).toEqual(submodule)
    expect(folderOf(submodule)).toBeUndefined()
  })
  it("tree ordering uses UTF-8 byte order across the supplementary plane", () => {
    expect(pairTrees([item("🌱")], [item("ﬀ")]).map(p => p.key)).toEqual(["ﬀ", "🌱"])
  })
  it("interleaved additions and deletions retain both unmatched tails", () => {
    const pairs = pairTrees([item("a"), item("c"), item("f")], [item("b"), item("c"), item("d"), item("e")])
    expect(pairs.map(p => p.key)).toEqual(["a", "b", "c", "d", "e", "f"])
    expect(pairs.filter(p => p.from && p.to).map(p => p.key)).toEqual(["c"])
  })
  it("a permission-only update carries the original object", () => {
    expect(pairTrees([file], [executable]).map(isCarried)).toEqual([true])
  })
  it("edits, insertions and removals require separate diff handling", () => {
    const next = item("app", MODE_FILE, "new")
    expect(pairTrees([item("a"), file], [next, item("z")]).map(isCarried)).toEqual([false, false, false])
  })
  it("an unchanged submodule remains an external reference", () => {
    expect(pairTrees([submodule], [submodule]).map(isCarried)).toEqual([false])
  })
  it("only the directory projection contains a tree entry", () => {
    expect([fileOf(folder), folderOf(folder), fileOf(link), folderOf(link)]).toEqual([undefined, folder, link, undefined])
  })
  it("a submodule revision conflict is a content conflict", () => {
    expect(mergeStep(submodule, item("app", MODE_SUBMODULE, "left"), item("app", MODE_SUBMODULE, "right")))
      .toEqual({ conflict: "both_modified" })
  })
  it("new symlink versus new submodule reports a kind change before both-added", () => {
    expect(mergeStep(undefined, link, submodule)).toEqual({ conflict: "type_changed" })
  })
  it("normal and executable additions conflict as two files of the same kind", () => {
    expect(mergeStep(undefined, file, executable)).toEqual({ conflict: "both_added" })
    expect(entryKind(executable.mode)).toBe("file")
  })
})

describe("displaying tree changes", () => {
  const row = (path: string, mode = MODE_FILE, size = 0): ListedEntry =>
    ({ path, mode, size, oid: "1".repeat(40), sha256: undefined })
  it("a listing with another page carries the version, count and continuation flag", () => {
    const data = Buffer.from(encodeListing([row("a"), row("b")], true))
    expect(data.subarray(0, 4).toString()).toBe("SFS1")
    expect([4, 8, 12].map(i => data.readUInt32LE(i))).toEqual([2, 2, 1])
  })
  it("the last page of an empty folder has no continuation bit or payload", () => {
    const data = Buffer.from(encodeListing([], false))
    expect([data.length, data.readUInt32LE(8), data.readUInt32LE(12)]).toEqual([16, 0, 0])
  })
  it("a multibyte name places the following record on the correct boundary", () => {
    const data = Buffer.from(encodeListing([row("文"), row("z", MODE_TREE)], false))
    expect(data.readUInt16LE(16 + 65)).toBe(3)
    expect(data.subarray(16 + 67, 16 + 70).toString()).toBe("文")
    expect(data[16 + entryBytes("文")]).toBe(2)
  })
  it("listing discriminators preserve the four published entry kinds", () => {
    const rows = [row("a"), row("b", MODE_TREE), row("c", MODE_SYMLINK), row("d", MODE_SUBMODULE)]
    const data = encodeListing(rows, false)
    expect(rows.map((_, i) => data[16 + i * 68])).toEqual([1, 2, 3, 4])
  })
  it("binary rows retain executable mode and full-width logical size", () => {
    const data = Buffer.from(encodeListing([row("script", 0o100755, 2 ** 34 + 7)], false))
    expect(data.readUInt32LE(17)).toBe(0o100755)
    expect(data.readBigUInt64LE(21)).toBe(2n ** 34n + 7n)
  })
  it("batches of listing rows split on encoded sizes with room for exact fits", () => {
    const names = ["a", "文", "b", "c"]
    expect(groupBySize(names, entryBytes, 138)).toEqual([["a", "文"], ["b", "c"]])
  })
})
