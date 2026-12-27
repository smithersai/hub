import { describe, expect, it } from "vitest"
import { isChange, isCheckpoint } from "../src/internal/httpChanges.ts"

describe("change shapes", () => {
  const dir = { path: "src", op: "mkdir" }
  const entry = { ...dir, repoId: "app/site" }
  const mount = { repoId: entry.repoId, ref: "main", baseCommitId: "base" }

  it("allows omitted permissions and both u32 endpoints", () => {
    for (const mode of [undefined, 0, 0o755, 0o100644, 0xffff_ffff]) expect(isChange({ ...dir, mode })).toBe(true)
  })
  it("refuses unsafe numeric conversions for both write routes", () => {
    for (const mode of [-1, 2 ** 32, 1.25, "420", "0644", false, null, {}, [420]]) {
      expect(isChange({ ...dir, mode })).toBe(false)
      expect(isCheckpoint({ overlay: [{ ...entry, mode }] })).toBe(false)
    }
  })
  it("requires a path and a known operation", () => {
    for (const change of [null, 0, [], {}, { op: "mkdir" }, { path: 1, op: "mkdir" }, { ...dir, op: "remove" }]) {
      expect(isChange(change)).toBe(false)
    }
    expect(isChange({ ...dir, op: "tombstone" })).toBe(true)
  })
  it("checks the blob name without coercing a single element list", () => {
    const put = { path: "file", op: "put" }
    expect(isChange(put)).toBe(false)
    expect(isChange({ ...put, sha256: ["a".repeat(64)] })).toBe(false)
    expect(isChange({ ...put, sha256: "a".repeat(64), size: 0 })).toBe(true)
  })
  it("requires a text target for a symlink", () => {
    const link = { path: "link", op: "symlink" }
    expect(isChange({ ...link, target: "src" })).toBe(true)
    expect(isChange({ ...link, target: ["src"] })).toBe(false)
    expect(isChange(link)).toBe(false)
  })
  it("does not accept fractional or rounded sizes", () => {
    for (const size of [-1, 0.1, 2 ** 53, "4", null]) expect(isChange({ ...dir, size })).toBe(false)
  })
  it("requires a repo ID on each overlay entry", () => {
    expect(isCheckpoint({ overlay: [entry, dir] })).toBe(false)
    expect(isCheckpoint({ overlay: [entry, { ...entry, repoId: 7 }] })).toBe(false)
  })
  it("requires resolved mounts and permits server-computed writable flags", () => {
    expect(isCheckpoint({ overlay: [], mounts: [mount, { ...mount, writable: true }] })).toBe(true)
    for (const invalid of [null, {}, { ...mount, ref: null }, { ...mount, baseCommitId: 2 }, { ...mount, writable: "no" }]) {
      expect(isCheckpoint({ overlay: [], mounts: [mount, invalid] })).toBe(false)
    }
  })
  it("distinguishes clearing a checkpoint from an omitted overlay", () => {
    expect(isCheckpoint({ overlay: [] })).toBe(true)
    expect(isCheckpoint({})).toBe(false)
    expect(isCheckpoint({ overlay: [entry], mounts: null })).toBe(false)
  })
  it("leaves valid stale generations for the conflict check", () => {
    for (const expectedGeneration of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(isCheckpoint({ expectedGeneration, overlay: [] })).toBe(true)
    }
    for (const expectedGeneration of ["1", 1.5, -1, null, 2 ** 53]) {
      expect(isCheckpoint({ expectedGeneration, overlay: [] })).toBe(false)
    }
  })
  it("accepts exactly the in-range neighbors of generated u32 boundaries", () => {
    for (const edge of [0, 2 ** 32]) {
      for (let n = -128; n < 128; n++) {
        for (const mode of [edge + n, edge + n + 0.5]) {
          const expected = mode === (mode >>> 0)
          expect(isChange({ ...dir, mode })).toBe(expected)
          expect(isCheckpoint({ overlay: [{ ...entry, mode }] })).toBe(expected)
        }
      }
    }
  })
})
