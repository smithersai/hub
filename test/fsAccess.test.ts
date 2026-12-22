/** Who may do what over real HTTP: accounts, members, trash, and what a stranger can learn. */
import { deflateSync } from "node:zlib"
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

describe("what a stranger can learn", () => {
  it("is the same from every route for a hidden project and an absent one", async () => {
    await newProject(hub, "ada", "ada/secret")
    const oid = "a".repeat(40)
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/v1/repos/ada/NAME/refs/main"],
      ["GET", `/v1/repos/ada/NAME/commits/${oid}`],
      ["GET", `/v1/repos/ada/NAME/commits/${oid}/tree.sfs1`],
      ["POST", "/v1/repos/ada/NAME/commits", { targetRef: "main", message: "m", delta: [] }],
      ["POST", "/v1/repos/ada/NAME/stacks", { name: "s" }],
      ["POST", "/v1/repos/ada/NAME/stacks/s/rebase", {}],
      ["POST", "/v1/repos/ada/NAME/stacks/s/land", {}],
      ["POST", "/v1/sandboxes", { mounts: [{ repoId: "ada/NAME" }] }],
      ["GET", "/v1/git/ada/NAME.git/info/refs?service=git-upload-pack"],
      ["GET", "/v1/fs/projects/ada/NAME/members"],
      ["PUT", "/v1/fs/projects/ada/NAME/members/eve", { role: "viewer" }],
      ["DELETE", "/v1/fs/projects/ada/NAME/members/eve"],
      ["POST", "/v1/fs/projects/ada/NAME/parts", "x"],
      ["POST", "/v1/fs/projects/ada/NAME/files", { oid, size: 1, parts: [oid] }],
      ["GET", "/v1/fs/projects/ada/NAME/trash"],
      ["GET", `/v1/fs/projects/ada/NAME/blobs/${oid}`]
    ]
    for (const [method, path, body] of routes) {
      const seen: Array<unknown> = []
      for (const name of ["secret", "never9"]) {
        const r = await legacyCall("eve", method, path.replace("NAME", name), body === undefined ? undefined : JSON.parse(JSON.stringify(body).replace("NAME", name)))
        seen.push([r.status, (await r.text()).replaceAll(name, "NAME")])
      }
      expect([path, seen[0]]).toEqual([path, seen[1]])
      expect([path, (seen[0] as [number])[0]]).toEqual([path, 404])
    }
  })
  it("does not include another account's object, asked for by ID", async () => {
    await newProject(hub, "ada", "ada/a")
    await newProject(hub, "eve", "eve/e")
    const repo = new Repo()
    const head = repo.commit({ secret: "only ada" })
    await save(hub, "ada", "ada/a", "main", repo, null, head)
    const blob = repo.git("rev-parse", `${head}:secret`)
    expect([
      (await call(hub, "eve", "POST", "/projects/eve/e/objects/missing", { oids: [blob, head] })).json.missing.length,
      (await call(hub, "eve", "GET", `/projects/eve/e/blobs/${blob}`)).status,
      (await call(hub, "eve", "GET", `/projects/eve/e/trees/${head}`)).status,
      (await call(hub, "eve", "POST", "/projects/eve/e/pack", { want: [head], have: [] })).status,
      (await call(hub, "eve", "PUT", "/projects/eve/e/branches/x", { requestId: "r", from: { commit: head } })).json.code
    ]).toEqual([2, 404, 404, 404, "objects_missing"])
  })
})

describe("what a member can learn", () => {
  it("does not include what kind of object a hidden project of the same account holds", async () => {
    for (const project of ["ada/hidden", "ada/shared"]) await newProject(hub, "ada", project)
    await hub.grant("ada", "ada/shared", "bob", "contributor")
    const repo = new Repo()
    const head = repo.commit({ secret: "plans" })
    await save(hub, "ada", "ada/hidden", "main", repo, null, head)
    const { part } = (await call(hub, "bob", "POST", "/projects/ada/shared/parts", deflateSync("other"))).json
    const ask = async (oid: string, id: string) => {
      const r = await call(hub, "bob", "POST", "/projects/ada/shared/files", { oid, size: 5, parts: [id] })
      return [r.status, Buffer.from(r.bytes).toString().replaceAll(oid, "OID")]
    }
    for (const id of ["f".repeat(64), part]) {
      const absent = await ask("a".repeat(40), id)
      expect(absent[0]).toBeGreaterThanOrEqual(400)
      for (const name of [head, `${head}^{tree}`, `${head}:secret`]) expect([name, await ask(repo.git("rev-parse", name), id)]).toEqual([name, absent])
    }
    // What the project itself holds is said plainly.
    await save(hub, "ada", "ada/shared", "main", repo, null, head)
    expect((await call(hub, "bob", "POST", "/projects/ada/shared/files", { oid: head, size: 5, parts: [part] })).json.error).toBe(`${head} is a commit, not a file.`)
  })
})

describe("trash", () => {
  it("is given up only by a maintainer or whoever owns the branch", async () => {
    await newProject(hub, "ada", "ada/team")
    const repo = new Repo()
    const first = repo.commit({ a: "1" })
    await save(hub, "ada", "ada/team", "main", repo, null, first)
    const at = "/projects/ada/team"
    await call(hub, "ada", "PUT", `${at}/branches/work`, { requestId: "w" })
    const work = repo.commit({ work: "a week of it" })
    await save(hub, "ada", "ada/team", "work", repo, first, work)
    for (const [actor, role] of [["carl", "contributor"], ["cleo", "contributor"], ["vera", "viewer"]] as const) await hub.grant("ada", "ada/team", actor, role)
    const gone = await call(hub, "carl", "DELETE", `${at}/branches/work?expectedHead=${work}`)
    expect((await call(hub, "vera", "GET", `${at}/trash`)).json.code).toBe("read_only")
    for (const actor of ["carl", "vera"]) expect((await call(hub, actor, "DELETE", `${at}/trash/${gone.json.id}`)).json.code).toBe("read_only")
    expect((await call(hub, "ada", "POST", `${at}/trash/${gone.json.id}/restore`)).status).toBe(200)
    // The owner of a branch may, and so may a maintainer who does not own it.
    for (const purger of ["cleo", "ada"]) {
      await call(hub, "cleo", "PUT", `${at}/branches/mine`, { requestId: purger })
      const { id } = (await call(hub, "cleo", "DELETE", `${at}/branches/mine?expectedHead=${first}`)).json
      expect((await call(hub, "carl", "DELETE", `${at}/trash/${id}`)).json.code).toBe("read_only")
      expect((await call(hub, purger, "DELETE", `${at}/trash/${id}`)).status).toBe(200)
      expect((await call(hub, "ada", "POST", `${at}/trash/${id}/restore`)).json.code).toBe("trash_not_found")
    }
  })
  it("of a public project is hidden from strangers, and purged content stops being served at once", async () => {
    await newProject(hub, "ada", "ada/open", { visibility: "public" })
    const repo = new Repo()
    const leaked = repo.commit({ ".env": "API_KEY=hunter2\n", kept: "k" })
    await save(hub, "ada", "ada/open", "main", repo, null, leaked)
    const [blob, tree, kept] = [".env", "", "kept"].map((path) => repo.git("rev-parse", `${leaked}:${path}`))
    repo.git("checkout", "-q", "--orphan", "clean")
    repo.git("rm", "-rfq", ".")
    const clean = repo.commit({ readme: "hi", kept: "k" })
    expect((await save(hub, "ada", "ada/open", "main", repo, leaked, clean, { force: true })).status).toBe(200)
    const at = "/projects/ada/open"
    expect((await call(hub, "eve", "GET", `${at}/trash`)).json.code).toBe("read_only")
    // A force push alone keeps it, for the person who may want it back.
    expect((await call(hub, "eve", "GET", `${at}/blobs/${blob}`)).status).toBe(200)
    for (const entry of (await call(hub, "ada", "GET", `${at}/trash`)).json.entries) expect((await call(hub, "ada", "DELETE", `${at}/trash/${entry.id}`)).status).toBe(200)
    for (const actor of ["eve", "ada"]) {
      expect((await call(hub, actor, "GET", `${at}/blobs/${blob}`)).status).toBe(404)
      expect((await call(hub, actor, "GET", `${at}/commits/${leaked}`)).status).toBe(404)
      expect((await call(hub, actor, "GET", `${at}/trees/${leaked}`)).status).toBe(404)
      expect((await call(hub, actor, "POST", `${at}/blobs/batch`, { oids: [blob] })).status).toBe(404)
      expect((await call(hub, actor, "POST", `${at}/pack`, { want: [leaked], have: [] })).status).toBe(404)
      expect((await call(hub, actor, "POST", `${at}/objects/missing`, { oids: [blob, tree, leaked, kept] })).json.missing).toHaveLength(3)
    }
    expect((await call(hub, "eve", "GET", `${at}/blobs/${kept}`)).status).toBe(200)
    expect(await hub.run(hub.fs.auditUsage("ada"))).toEqual(await hub.run(hub.fs.usage({ actor: "ada" }, "ada")))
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
  it("keeps a submodule through push, clone, update and purge without ever looking for its commit", async () => {
    const pushed = await pushBoth("ada/mods", { name: "f", mode: 0o160000, oid: X }, { name: "f", mode: 0o160000, oid: "b".repeat(40) })
    expect(pushed.json).toMatchObject({ applied: true })
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", `${hub.url.replace("http://", `http://x:${token("ada")}@`)}/v1/git/ada/mods.git`, ".")).status).toBe(0)
    expect(clone.git("ls-tree", "HEAD")).toContain(`160000 commit ${"b".repeat(40)}`)
    clone.git("checkout", "-q", "-b", "topic")
    clone.git("commit", "-q", "--allow-empty", "-m", "t")
    expect((await clone.net("push", "-q", "origin", "topic")).status).toBe(0)
    const head = clone.git("rev-parse", "HEAD")
    const { id } = (await call(hub, "ada", "DELETE", `/projects/ada/mods/branches/topic?expectedHead=${head}`)).json
    expect((await call(hub, "ada", "DELETE", `/projects/ada/mods/trash/${id}`)).status).toBe(200)
    expect((await call(hub, "ada", "GET", `/projects/ada/mods/commits/${head}`)).status).toBe(404)
    expect((await call(hub, "ada", "GET", `/projects/ada/mods/trees/${pushed.json.branch.head}`)).status).toBe(200)
  })
})

describe("hostile input", () => {
  it("answers 400 to names that are not valid Unicode, wherever a branch is named", async () => {
    await newProject(hub, "ada", "ada/names")
    const repo = new Repo()
    const head = repo.commit({ a: "1" })
    await save(hub, "ada", "ada/names", "main", repo, null, head)
    const at = "/v1/fs/projects/ada/names"
    const send = async (method: string, path: string, body?: string) => {
      const r = await fetch(`${hub.url}${path}`, { method, headers: { authorization: `Bearer ${token("ada")}` }, ...(body === undefined ? {} : { body }) })
      return [r.status, ((await r.json()) as { code: string }).code]
    }
    expect(await send("PUT", `${at}/branches/x`, '{"requestId":"r","from":{"branch":"\\ud800"}}')).toEqual([400, "invalid_request"])
    expect(await send("POST", "/v1/fs/projects", '{"project":"ada/z","requestId":"r","defaultBranch":"\\udc00"}')).toEqual([400, "invalid_request"])
    await call(hub, "ada", "PUT", "/projects/ada/names/branches/b", { requestId: "b" })
    const { id } = (await call(hub, "ada", "DELETE", `/projects/ada/names/branches/b?expectedHead=${head}`)).json
    expect(await send("POST", `${at}/trash/${id}/restore`, '{"as":"\\ud800"}')).toEqual([400, "invalid_request"])
    expect(await send("GET", `${at}/branches/%ff`)).toEqual([400, "invalid_request"])
  })
  it("refuses a name over 4,096 bytes at upload, and lists one of exactly that", async () => {
    await newProject(hub, "ada", "ada/long")
    const upload = async (name: string) => {
      const objects: Array<RawObject> = []
      const tree = put(objects, { kind: "tree", bytes: encodeTree([{ name, mode: 0o100644, oid: put(objects, { kind: "blob", bytes: Buffer.from("x") }) }]) })
      const head = put(objects, { kind: "commit", bytes: encodeCommit({ tree, parents: [], ...person }) })
      return { head, up: await call(hub, "ada", "POST", "/projects/ada/long/packs", writePack(objects)) }
    }
    for (const name of ["n".repeat(4_097), "n".repeat(70_000), `${"é".repeat(2_048)}n`]) expect((await upload(name)).up.json.code).toBe("unsupported_path")
    const { head } = await upload("é".repeat(2_048))
    expect((await call(hub, "ada", "GET", `/projects/ada/long/trees/${head}`)).status).toBe(200)
  })
  it("answers a path too long to list, compare or merge with its own error, and lists the folder itself", async () => {
    await newProject(hub, "ada", "ada/deep")
    const at = "/projects/ada/deep"
    const save = async (branch: string, names: ReadonlyArray<string>, expectedHead: string | null, parents: ReadonlyArray<string>) => {
      const objects: Array<RawObject> = []
      const oid = put(objects, { kind: "blob", bytes: Buffer.from("x") })
      let tree = put(objects, { kind: "tree", bytes: encodeTree(names.map((name) => ({ name, mode: 0o100644, oid }))) })
      for (let i = 0; i < 17; i++) tree = put(objects, { kind: "tree", bytes: encodeTree([{ name: "d".repeat(4_000), mode: 0o040000, oid: tree }]) })
      const head = put(objects, { kind: "commit", bytes: encodeCommit({ tree, parents, ...person }) })
      await call(hub, "ada", "POST", `${at}/packs`, writePack(objects))
      expect((await call(hub, "ada", "POST", `${at}/branches/${branch}/push`, { expectedHead, head })).status).toBe(200)
      return head
    }
    const head = await save("main", ["f"], null, [])
    const refused = { code: "unsupported_path" }
    expect((await call(hub, "ada", "GET", `${at}/trees/${head}?depth=all`)).json).toMatchObject(refused)
    expect((await call(hub, "ada", "GET", `${at}/trees/${head}`)).status).toBe(200)
    const mine = await save("mine", ["f", "g"], null, [head])
    await save("main", ["e", "f"], head, [head])
    expect((await call(hub, "ada", "GET", `${at}/compare?from=${head}&to=${mine}`)).json).toMatchObject(refused)
    expect((await call(hub, "ada", "POST", `${at}/branches/mine/update`, { expectedHead: mine })).json).toMatchObject(refused)
  })
  it("tells nobody what broke inside, on either kind of route", async () => {
    // `%` alone is a malformed escape, which older code let through as an exception.
    for (const path of ["/v1/fs/projects/ada/%/branches", "/v1/repos/%/x/refs/main", "/v1/git/%/x.git/info/refs"]) {
      const text = await (await legacyCall("ada", "GET", path)).text()
      expect([path, /URIError|TypeError|at \S+:\d+/.test(text)]).toEqual([path, false])
    }
  })
  it("refuses a body before reading it when the caller may not send one", async () => {
    const started = process.memoryUsage().rss
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1 << 20
        if (sent > 1 << 30) controller.close()
        else controller.enqueue(new Uint8Array(1 << 20))
      }
    })
    const r = await fetch(`${hub.url}/v1/fs/projects/ada/secret/packs`, { method: "POST", headers: { authorization: `Bearer ${token("eve")}` }, body, duplex: "half" } as RequestInit).then((x) => x.status, () => "closed")
    expect([404, "closed"]).toContain(r)
    expect(sent).toBeLessThan(64 << 20)
    expect(process.memoryUsage().rss - started).toBeLessThan(256 << 20)
  })
})
