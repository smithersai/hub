import { describe, expect, it } from "vitest"
import { branchRevAfter, branchRevKey, CommitQueue, entryBytes, jsonRowBytes, Page } from "../src/internal/fsModel.ts"

const project = "studio/demo"
const key = (revision: number, name: string) => branchRevKey(project, revision, name)
const after = (revision: number) => branchRevAfter(project, revision)

describe("branch revision cursors", () => {
  it("a workspace at revision zero still observes the first update", () => {
    expect(after(0) < key(1, "main")).toBe(true)
  })
  it("a since cursor skips all names sharing the requested revision", () => {
    const updates = [key(3, "x"), key(4, "a"), key(4, "z"), key(4, "road/map"), key(5, "a")]
    expect(updates.filter(row => row > after(4))).toEqual([key(5, "a")])
  })
  it("the revision field sorts numerically across base-36 carries", () => {
    const keys = [34, 35, 36, 37, 1295, 1296].map(n => key(n, "main"))
    expect([...keys].reverse().sort()).toEqual(keys)
  })
  it("a continuation survives the transition from z to 10", () => {
    expect(key(35, "last") < after(35) && after(35) < key(36, "first")).toBe(true)
  })
  it("revision takes precedence over the branch display name", () => {
    expect(key(4, "z") < key(5, "a")).toBe(true)
  })
  it("non-ASCII branch names round-trip through the revision suffix", () => {
    const name = "feature/新機能 🌊"
    const encoded = key(12, name)
    expect(decodeURIComponent(encoded.slice(encoded.lastIndexOf(":") + 1))).toBe(name)
  })
  it("the same revision and branch remain distinguishable across workspace projects", () => {
    expect(branchRevKey("studio/a", 6, "main")).not.toBe(branchRevKey("studio/b", 6, "main"))
    expect(branchRevAfter("studio/a", 6)).not.toBe(branchRevAfter("studio/b", 6))
  })
})

describe("revision result pages", () => {
  it("an exactly full page does not promise more rows without observing one", () => {
    const page = new Page<string>(2, 10)
    page.add("a", 4)
    page.add("b", 6)
    expect([page.rows, page.more]).toEqual([["a", "b"], false])
  })
  it("a row-count continuation does not consume the next revision", () => {
    const page = new Page<string>(1, 100)
    page.add(key(1, "main"), 10)
    page.add(key(2, "main"), 10)
    expect([page.rows, page.more]).toEqual([[key(1, "main")], true])
  })
  it("the byte limit can stop a page before the row count is exhausted", () => {
    const page = new Page<string>(10, 137)
    for (const path of ["a", "文"]) page.add(path, entryBytes(path))
    expect([page.rows, page.more]).toEqual([["a"], true])
  })
  it("the first row is returned on its own even if larger than the page budget", () => {
    const page = new Page<string>(3, 20)
    page.add("large", 100)
    expect(page.more).toBe(false)
    page.add("next", 1)
    expect([page.rows, page.more]).toEqual([["large"], true])
  })
  it("JSON diff estimates account for quoting and multibyte path characters", () => {
    expect(jsonRowBytes('a"文') - jsonRowBytes("a")).toBe(5)
  })
})

describe("revision history work queue", () => {
  it("parents discovered mid-walk run before older waiting revisions", () => {
    const queue = new CommitQueue()
    queue.push("root", 1)
    queue.push("head", 4)
    expect(queue.pop()).toBe("head")
    queue.push("parent", 3)
    expect([queue.pop(), queue.pop()]).toEqual(["parent", "root"])
  })
  it("checking the pending frontier skips already visited revisions without dequeuing", () => {
    const queue = new CommitQueue()
    queue.push("base", 1)
    queue.push("tip", 2)
    expect(queue.every(id => id === "base")).toBe(false)
    expect(queue.size).toBe(2)
    queue.pop()
    expect(queue.every(id => id === "base")).toBe(true)
    expect(queue.size).toBe(1)
  })
  it("equal-generation siblings retain discovery order around a newer commit", () => {
    const queue = new CommitQueue()
    queue.push("left", 2)
    queue.push("new", 3)
    queue.push("right", 2)
    expect([queue.pop(), queue.pop(), queue.pop(), queue.pop()]).toEqual(["new", "left", "right", undefined])
  })
})
