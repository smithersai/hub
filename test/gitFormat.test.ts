import { describe, expect, it } from "vitest"
import { computeGitTreeOid, gitObjectHash, hashGitBlob, sha256Hex } from "../src/GitFormat.ts"
import type { TreeEntry } from "../src/Manifest.ts"

describe("Git tree file contents", () => {
  const empty = new Uint8Array()
  const file: TreeEntry = { path: "empty.txt", kind: "file", mode: 0o100644, size: 0, sha256: sha256Hex(empty) }

  it("requires a blob OID even for a zero-byte file", () => {
    expect(() => computeGitTreeOid([file], new Map())).toThrow("Missing Git blob OID for empty.txt")
  })

  it("encodes an explicitly mapped empty blob in the tree", () => {
    const oid = hashGitBlob(empty)
    const payload = Buffer.concat([Buffer.from("100644 empty.txt\0"), Buffer.from(oid, "hex")])
    expect(computeGitTreeOid([file], new Map([[file.path, oid]]))).toBe(gitObjectHash("tree", payload))
  })
})
