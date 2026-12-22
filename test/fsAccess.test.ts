/** Who may do what over real HTTP: accounts, members, trash, and what a stranger can learn. */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { encodeCommit, encodeTree, hashObject, type TreeItem } from "../src/internal/gitObject.ts"
import { type RawObject, writePack } from "../src/internal/gitPack.ts"
import { call, newProject, removeTempDirs, Repo, save, startHub, tempDir, type TestHub, token } from "./support/fsHarness.ts"

let hub: TestHub
beforeAll(async () => {
  hub = await startHub({ dir: tempDir() })
})
afterAll(async () => {
  await hub.close()
  removeTempDirs()
})

const person = { name: "a", email: "a@b", atSec: 1, message: "m" }
const legacyCall = (actor: string, method: string, path: string, body?: unknown) =>
  fetch(`${hub.url}${path}`, { method, headers: { authorization: `Bearer ${token(actor)}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const put = (list: Array<RawObject>, object: RawObject): string => {
  list.push(object)
  return hashObject(object.kind, object.bytes)
}

describe("a push of objects that do not fit together", () => {
  const X = hashObject("blob", Buffer.from("never uploaded"))
  /** Push a parent whose tree has `before`, then a child whose tree has `after`. */
  const pushBoth = async (project: string, before: TreeItem, after: TreeItem, extra: Array<RawObject> = []) => {
    await newProject(hub, "ada", project)
    const objects = [...extra]
    const parent = put(objects, { kind: "commit", bytes: encodeCommit({ tree: put(objects, { kind: "tree", bytes: encodeTree([before]) }), parents: [], ...person }) })
    const child = put(objects, { kind: "commit", bytes: encodeCommit({ tree: put(objects, { kind: "tree", bytes: encodeTree([after]) }), parents: [parent], ...person }) })
    expect((await call(hub, "ada", "POST", `/projects/${project}/packs`, writePack(objects))).status).toBe(200)
    return call(hub, "ada", "POST", `/projects/${project}/branches/main/push`, { expectedHead: null, head: child })
  }
  it("is refused when a file has the ID its parent used for a submodule", async () => {
    const pushed = await pushBoth("ada/sub", { name: "f", mode: 0o160000, oid: X }, { name: "f", mode: 0o100644, oid: X })
    expect([pushed.status, pushed.json.code, pushed.json.details.missing]).toEqual([409, "objects_missing", [X]])
  })
  it("is refused when a folder has the ID its parent used for a submodule", async () => {
    expect((await pushBoth("ada/subdir", { name: "f", mode: 0o160000, oid: X }, { name: "f", mode: 0o040000, oid: X })).json.code).toBe("objects_missing")
  })
  it("is refused when a folder is used as a file, or a file as a folder", async () => {
    const empty = { kind: "tree" as const, bytes: new Uint8Array(0) }
    const tree = hashObject("tree", empty.bytes)
    expect((await pushBoth("ada/mix1", { name: "f", mode: 0o040000, oid: tree }, { name: "f", mode: 0o100644, oid: tree }, [empty])).json.code).toBe("invalid_object")
    const file = { kind: "blob" as const, bytes: Buffer.from("file") }
    const oid = hashObject("blob", file.bytes)
    expect((await pushBoth("ada/mix2", { name: "f", mode: 0o100644, oid }, { name: "f", mode: 0o040000, oid }, [file])).json.code).toBe("invalid_object")
  })
})
