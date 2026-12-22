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

describe("accounts", () => {
  it("lets a person claim only the account with their own name", async () => {
    const taken = await call(hub, "mallory", "POST", "/projects", { project: "victim/x", requestId: "1" })
    expect([taken.status, taken.json.code]).toEqual([403, "account_forbidden"])
    expect((await call(hub, "victim", "POST", "/projects", { project: "victim/app", requestId: "2" })).status).toBe(201)
    expect((await call(hub, "mallory", "POST", "/projects", { project: "victim/y", requestId: "3" })).json.code).toBe("account_forbidden")
    expect((await call(hub, "mallory", "POST", "/projects", { project: "Mallory/y", requestId: "3" })).json.code).toBe("account_forbidden")
  })
  it("does not let a snapshot project open the way to someone else's account", async () => {
    await hub.legacy("alice", "corp", "app")
    // "-" sorts before "app".
    await hub.legacy("mallory", "corp", "-")
    expect((await call(hub, "mallory", "POST", "/projects", { project: "corp/x", requestId: "1" })).status).toBe(403)
    await hub.run(hub.fs.createAccount("corp", "alice"))
    expect((await call(hub, "alice", "POST", "/projects", { project: "corp/y", requestId: "2" })).status).toBe(201)
    await expect(hub.legacy("mallory", "corp", "z")).rejects.toThrow("belongs to someone else")
    await expect(hub.legacy("alice", "corp", "y")).rejects.toThrow()
    // The directory hears of a project first, so its name is taken from then on.
    await hub.run(hub.fs.directory.addProject("corp/w", "alice"))
    await expect(hub.legacy("alice", "corp", "w")).rejects.toThrow()
    await hub.legacy("alice", "corp", "z")
    expect((await call(hub, "alice", "POST", "/projects", { project: "corp/z", requestId: "3" })).json.code).toBe("project_exists")
  })
  it("hands an account over whole, and takes every right from who had it", async () => {
    await hub.run(hub.fs.createAccount("shop", "ann"))
    await expect(hub.run(hub.fs.createAccount("shop", "ben"))).rejects.toThrow("already has an owner")
    await newProject(hub, "ann", "shop/a")
    await newProject(hub, "ann", "shop/b")
    await expect(hub.run(hub.fs.transferAccount("shop", "ben", "mallory"))).rejects.toThrow("does not belong to ben")
    await hub.run(hub.fs.transferAccount("shop", "ann", "ben"))
    await hub.run(hub.fs.transferAccount("shop", "ann", "ben"))
    expect((await call(hub, "ann", "GET", "/projects")).json.projects).toEqual([])
    for (const path of ["/projects/shop/a", "/projects/shop/a/trash", "/projects/shop/a/members"]) expect((await call(hub, "ann", "GET", path)).json.code).toBe("project_not_found")
    expect((await call(hub, "ann", "GET", "/accounts/shop/usage")).json.code).toBe("account_forbidden")
    expect((await call(hub, "ann", "POST", "/projects", { project: "shop/c", requestId: "c" })).json.code).toBe("account_forbidden")
    // The person who made a project cannot use that request again either.
    expect((await call(hub, "ann", "POST", "/projects", { project: "shop/a", requestId: "make-shop/a" })).json.code).toBe("account_forbidden")
    expect((await call(hub, "ben", "GET", "/projects")).json.projects).toMatchObject([{ project: "shop/a", role: "maintainer" }, { project: "shop/b", role: "maintainer" }])
    expect((await call(hub, "ben", "GET", "/accounts/shop/usage")).status).toBe(200)
  })
})

describe("members", () => {
  it("adds, changes and removes them, and a removed one is a stranger at once", async () => {
    await newProject(hub, "mia", "mia/p")
    const at = "/projects/mia/p/members"
    expect((await call(hub, "mia", "PUT", `${at}/cal`, { role: "contributor" })).json).toEqual({ actor: "cal", role: "contributor", owner: false })
    await call(hub, "mia", "PUT", `${at}/mo`, { role: "maintainer" })
    await call(hub, "mo", "PUT", `${at}/vi`, { role: "viewer" })
    expect((await call(hub, "mia", "GET", at)).json.members).toEqual([
      { actor: "mia", role: "maintainer", owner: true },
      { actor: "cal", role: "contributor", owner: false },
      { actor: "mo", role: "maintainer", owner: false },
      { actor: "vi", role: "viewer", owner: false }
    ])
    for (const actor of ["cal", "vi"]) {
      expect((await call(hub, actor, "GET", at)).json.code).toBe("read_only")
      expect((await call(hub, actor, "PUT", `${at}/eve`, { role: "viewer" })).json.code).toBe("read_only")
      expect((await call(hub, actor, "DELETE", `${at}/mo`)).json.code).toBe("read_only")
    }
    expect((await call(hub, "eve", "PUT", `${at}/eve`, { role: "maintainer" })).json.code).toBe("project_not_found")
    // Nobody lowers or removes the owner, not even the owner.
    for (const actor of ["mo", "mia"]) {
      expect((await call(hub, actor, "PUT", `${at}/mia`, { role: "viewer" })).json.code).toBe("invalid_request")
      expect((await call(hub, actor, "DELETE", `${at}/mia`)).json.code).toBe("invalid_request")
    }
    const narrow = { token: token("mia", ["mia/p"]) }
    expect((await call(hub, narrow, "PUT", `${at}/eve`, { role: "viewer" })).json.code).toBe("read_only")
    expect((await call(hub, "mia", "DELETE", `${at}/cal`)).status).toBe(200)
    expect((await call(hub, "mia", "DELETE", `${at}/cal`)).status).toBe(200)
    expect((await call(hub, "cal", "GET", "/projects/mia/p")).json.code).toBe("project_not_found")
    expect((await call(hub, "cal", "GET", "/projects")).json.projects).toEqual([])
    expect((await call(hub, "vi", "DELETE", `${at}/vi`)).status).toBe(200)
    expect((await call(hub, "vi", "GET", "/projects/mia/p")).json.code).toBe("project_not_found")
    for (const [actor, role] of [["a b", "viewer"], ["x", "owner"], ["x", undefined]] as const) expect((await call(hub, "mia", "PUT", `${at}/${encodeURIComponent(actor)}`, { role })).status).toBe(400)
  })
  it("removes members of a snapshot project, but never its last maintainer", async () => {
    await hub.legacy("sam", "snap", "p")
    const grant = (targetActor: string, role: "maintainer" | "viewer") => hub.run(hub.vcs.grantRole({ actor: "sam", repoId: "snap/p", targetActor, role }))
    const revoke = (actor: string, targetActor: string) => hub.run(hub.vcs.revokeRole({ actor, repoId: "snap/p", targetActor }))
    await grant("val", "viewer")
    await expect(revoke("val", "sam")).rejects.toThrow("only maintainers")
    await expect(revoke("sam", "sam")).rejects.toThrow("no maintainer left")
    await revoke("sam", "val")
    expect((await legacyCall("val", "GET", "/v1/repos/snap/p/refs/main")).status).toBe(403)
    expect((await call(hub, "val", "GET", "/projects")).json.projects).toEqual([])
    await grant("pat", "maintainer")
    await revoke("sam", "sam")
    await expect(revoke("pat", "pat")).rejects.toThrow("no maintainer left")
  })
})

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
