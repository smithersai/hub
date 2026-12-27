import { Client } from "./support/fsClient.ts"
import { histories, history } from "./support/branchHistory.ts"
import * as nodePath from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { call, newProject, removeTempDirs, Repo, save, startHub, tempDir, type TestHub, token } from "./support/fsHarness.ts"

let hub: TestHub
beforeAll(async () => {
  hub = await startHub({ dir: tempDir() })
})
afterAll(async () => {
  await hub.close()
  removeTempDirs()
})

let counter = 0
/** A fresh project with one commit on main. */
async function seeded(files: Record<string, string> = { "a.txt": "a\n", "dir/b.txt": "b\n" }, actor = "ada") {
  const project = `${actor}/p${++counter}`
  await newProject(hub, actor, project)
  const repo = new Repo()
  const first = repo.commit(files, "first")
  const pushed = await save(hub, actor, project, "main", repo, null, first)
  expect(pushed.status).toBe(200)
  return { project, repo, first, at: `/projects/${project}` }
}

function listing(bytes: Uint8Array) {
  const b = Buffer.from(bytes)
  expect(b.subarray(0, 4).toString()).toBe("SFS1")
  expect(b.readUInt32LE(4)).toBe(2)
  const entries = []
  let at = 16
  for (let i = 0; i < b.readUInt32LE(8); i++) {
    const n = b.readUInt16LE(at + 65)
    entries.push({
      kind: b.readUInt8(at),
      mode: b.readUInt32LE(at + 1),
      size: Number(b.readBigUInt64LE(at + 5)),
      oid: b.subarray(at + 13, at + 33).toString("hex"),
      sha256: b.subarray(at + 33, at + 65).toString("hex"),
      path: b.subarray(at + 67, at + 67 + n).toString()
    })
    at += 67 + n
  }
  expect(at).toBe(b.length)
  return { entries, more: (b.readUInt32LE(12) & 1) === 1 }
}

const remote = (project: string, actor = "ada") => hub.url.replace("http://", `http://x:${token(actor)}@`) + `/v1/git/${project}.git`

describe("protocol envelope", () => {
  it("describes itself without a token and stamps every reply", async () => {
    const response = await fetch(`${hub.url}/v1/fs`)
    expect(response.status).toBe(200)
    expect(response.headers.get("x-sfs-protocol")).toBe("1")
    expect(await response.json()).toMatchObject({ protocol: 1, minProtocol: 1, limits: { packBytes: 33554432, trashDays: 30 } })
    const denied = await fetch(`${hub.url}/v1/fs/projects`)
    expect(denied.status).toBe(401)
    expect(denied.headers.get("x-sfs-protocol")).toBe("1")
    expect(await denied.json()).toMatchObject({ tag: "FsError", code: "unauthenticated", retryable: false })
  })
  it("refuses a newer daemon and unknown routes", async () => {
    const newer = await call(hub, "ada", "GET", "/projects", undefined, { "x-sfs-protocol": "2" })
    expect([newer.status, newer.json.code, newer.json.details]).toEqual([426, "protocol_unsupported", { min: 1, max: 1 }])
    expect((await call(hub, "ada", "GET", "/nope")).json.code).toBe("route_not_found")
    expect((await call(hub, "ada", "GET", "/projects/a/b/%E0%A4%A")).json.code).toBe("invalid_request")
  })
})

describe("catalog", () => {
  it("lists members' projects with paging and change detection", async () => {
    await newProject(hub, "cat", "cat/one")
    await newProject(hub, "cat", "cat/two", { visibility: "public" })
    const all = await call(hub, "cat", "GET", "/projects")
    expect(all.json.projects.map((p: { project: string }) => p.project)).toEqual(["cat/one", "cat/two"])
    expect(all.json.projects[0]).toEqual({ project: "cat/one", account: "cat", name: "one", format: "git", visibility: "private", role: "maintainer", defaultBranch: "main", revision: 0, branches: 0 })
    expect((await call(hub, "cat", "GET", "/projects", undefined, { "if-none-match": all.headers.get("etag")! })).status).toBe(304)
    expect((await call(hub, "cat", "GET", `/projects?known=${all.json.version}`)).status).toBe(304)
    const page = await call(hub, "cat", "GET", "/projects?limit=1")
    expect(page.json.next).toBe("cat/one")
    expect((await call(hub, "cat", "GET", `/projects?limit=1&after=${encodeURIComponent(page.json.next)}`)).json).toMatchObject({ next: null, projects: [{ project: "cat/two" }] })
    const repo = new Repo()
    await save(hub, "cat", "cat/one", "main", repo, null, repo.commit({ x: "1" }))
    const changed = await call(hub, "cat", "GET", `/projects?known=${all.json.version}`)
    expect(changed.json.projects[0]).toMatchObject({ revision: 1, branches: 1 })
    // A public project opens by name but is not in a stranger's list.
    expect((await call(hub, "bob", "GET", "/projects")).json.projects).toEqual([])
    expect((await call(hub, "bob", "GET", "/projects/cat/two")).json.role).toBe("viewer")
  })
  it("reports only what changed since a revision, including deletions", async () => {
    const { at, first } = await seeded()
    for (const name of ["one", "feat/two", "three"]) expect((await call(hub, "ada", "PUT", `${at}/branches/${encodeURIComponent(name)}`, { requestId: name })).status).toBe(201)
    const all = await call(hub, "ada", "GET", `${at}/branches`)
    expect(all.json.branches.map((b: { name: string }) => b.name)).toEqual(["feat/two", "main", "one", "three"])
    expect((await call(hub, "ada", "GET", `${at}/branches?known=${all.json.revision}`)).status).toBe(304)
    await call(hub, "ada", "DELETE", `${at}/branches/one?expectedHead=${first}`)
    await call(hub, "ada", "PUT", `${at}/branches/four`, { requestId: "4" })
    const since = await call(hub, "ada", "GET", `${at}/branches?since=${all.json.revision}`)
    expect(since.json).toMatchObject({ reset: false, deleted: ["one"], next: null })
    expect(since.json.branches.map((b: { name: string }) => b.name)).toEqual(["four"])
    expect((await call(hub, "ada", "GET", `${at}/branches?since=999999`)).json.reset).toBe(true)
    const paged: Array<string> = []
    let next: string | null = ""
    while (next !== null) {
      const page = await call(hub, "ada", "GET", `${at}/branches?limit=2${next === "" ? "" : `&after=${encodeURIComponent(next)}`}`)
      paged.push(...page.json.branches.map((b: { name: string }) => b.name))
      next = page.json.next
    }
    expect(paged).toEqual(["feat/two", "four", "main", "three"])
  })
  it("creates a project once per request ID and keeps accounts to their owner", async () => {
    const body = { project: "own/a", requestId: "r1" }
    expect((await call(hub, "own", "POST", "/projects", body)).status).toBe(201)
    expect((await call(hub, "own", "POST", "/projects", body)).status).toBe(200)
    expect((await call(hub, "own", "POST", "/projects", { ...body, requestId: "r2" })).json.code).toBe("project_exists")
    expect((await call(hub, "bob", "POST", "/projects", { project: "own/b", requestId: "r" })).json.code).toBe("account_forbidden")
    for (const project of ["own", "own/..", "own/a/b", "own/a b", "/x"]) {
      expect((await call(hub, "own", "POST", "/projects", { project, requestId: "x" })).json.code).toBe("invalid_request")
    }
  })
})

describe("reading", () => {
  it("lists, pages and reads exactly what Git wrote", async () => {
    const files: Record<string, string> = { "a-b": "1", "a.txt": "22", "a/x": "333", "a/y/z": "4444", "a0": "5", "ünï/→": "6" }
    const { at, repo, first } = await seeded(files)
    const want = repo.git("-c", "core.quotepath=off", "ls-tree", "-r", "-t", "--format=%(objectmode) %(objectname) %(path)", first).split("\n")
    const deep = listing((await call(hub, "ada", "GET", `${at}/trees/${first}?depth=all`)).bytes)
    expect(deep.more).toBe(false)
    expect(deep.entries.map((e) => `${e.mode.toString(8).padStart(6, "0")} ${e.oid} ${e.path}`)).toEqual(want)
    for (const limit of [1, 2, 3, 5]) {
      const seen: Array<string> = []
      let after = ""
      for (;;) {
        const page = listing((await call(hub, "ada", "GET", `${at}/trees/${first}?depth=all&limit=${limit}${after === "" ? "" : `&after=${encodeURIComponent(after)}`}`)).bytes)
        seen.push(...page.entries.map((e) => e.path))
        if (!page.more) break
        after = page.entries[page.entries.length - 1]!.path
      }
      expect(seen).toEqual(deep.entries.map((e) => e.path))
    }
    const top = listing((await call(hub, "ada", "GET", `${at}/trees/${first}`)).bytes)
    expect(top.entries.map((e) => e.path)).toEqual(["a-b", "a.txt", "a", "a0", "ünï"])
    const x = deep.entries.find((e) => e.path === "a/x")!
    const blob = await call(hub, "ada", "GET", `${at}/blobs/${x.oid}`)
    expect([Buffer.from(blob.bytes).toString(), blob.headers.get("x-sfs-sha256"), blob.headers.get("etag")]).toEqual(["333", x.sha256, `"${x.oid}"`])
    const part = await call(hub, "ada", "GET", `${at}/blobs/${deep.entries.find((e) => e.path === "a/y/z")!.oid}`, undefined, { range: "bytes=1-2" })
    expect([part.status, Buffer.from(part.bytes).toString(), part.headers.get("content-range")]).toEqual([206, "44", "bytes 1-2/4"])
    expect((await call(hub, "ada", "GET", `${at}/blobs/${x.oid}`, undefined, { range: "bytes=9-" })).status).toBe(416)
    const oids = [x.oid, deep.entries.find((e) => e.path === "a-b")!.oid, x.oid]
    const batch = Buffer.from((await call(hub, "ada", "POST", `${at}/blobs/batch`, { oids })).bytes)
    expect([batch.subarray(0, 4).toString(), batch.readUInt32LE(4), batch.subarray(8, 72).toString(), batch.subarray(76, 79).toString()]).toEqual(["BCH1", 3, x.sha256, "333"])
    expect((await call(hub, "ada", "POST", `${at}/blobs/batch`, { oids: [x.oid, "0".repeat(40)] })).json.code).toBe("object_not_found")
    expect((await call(hub, "ada", "GET", `${at}/commits/${first}`)).json).toMatchObject({ oid: first, parents: [], shallow: false, author: { name: "Ada", email: "ada@example.dev" }, message: "first\n" })
  })
  it("compares like git diff-tree, across pages", async () => {
    const { at, repo, first, project } = await seeded({ keep: "k", "d/one": "1", "d/two": "2", swap: "file", "e/f/g": "g" })
    const second = repo.commit({ "d/one": "1!", "d/three": "3", "d/two": null, swap: null, "swap/inner": "x", "e/f/g": null, zed: "z" })
    await save(hub, "ada", project, "main", repo, first, second)
    const want = repo.git("diff-tree", "-r", "--no-renames", "--name-status", first, second).split("\n").map((l) => l.replace("\t", " ")).sort()
    const letter: Record<string, string> = { added: "A", deleted: "D", modified: "M" }
    for (const limit of [1, 2, 100]) {
      const seen: Array<string> = []
      let next: string | null = ""
      while (next !== null) {
        const page = await call(hub, "ada", "GET", `${at}/compare?from=${first}&to=${second}&limit=${limit}${next === "" ? "" : `&after=${encodeURIComponent(next)}`}`)
        expect(page.status).toBe(200)
        seen.push(...page.json.changes.map((c: { status: string; path: string }) => `${letter[c.status]} ${c.path}`))
        next = page.json.next
      }
      expect(seen.sort()).toEqual(want)
    }
  })
})

describe("saving plain Git commits", () => {
  it("keeps object IDs, including signatures, odd headers and time zones", async () => {
    const { project, repo, first, at } = await seeded()
    const tree = repo.git("rev-parse", "HEAD^{tree}")
    const odd = `tree ${tree}\nparent ${first}\nauthor Zoë <z@x> 1700000000 -0730\ncommitter Bot <> 1700000001 +1345\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\nchange-id kkmpptqzzyx\nencoding ISO-8859-1\n\nno newline at end \xe9`
    const oid = repo.gitBytes(["hash-object", "-t", "commit", "-w", "--stdin"], Buffer.from(odd, "latin1")).toString().trim()
    expect((await save(hub, "ada", project, "main", repo, first, oid)).json).toMatchObject({ applied: true, previousHead: first, branch: { head: oid } })
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", remote(project), ".")).out).toBe("")
    expect(clone.git("rev-parse", "HEAD")).toBe(oid)
    expect(clone.gitBytes(["cat-file", "commit", oid]).toString("latin1")).toBe(odd)
    expect(clone.try("fsck", "--full").status).toBe(0)
    expect((await call(hub, "ada", "GET", `${at}/commits/${oid}`)).json.author).toEqual({ name: "Zoë", email: "z@x", at: 1700000000000, timezone: "-0730" })
  })
  it("clones and fetches whole when a revert brings an old folder back", async () => {
    const { project, repo, first } = await seeded({ f: "1", g: "g", "d/h": "h" })
    const changed = repo.commit({ f: "2" })
    const reverted = repo.commit({ f: "1" })
    expect(repo.git("rev-parse", `${reverted}^{tree}`)).toBe(repo.git("rev-parse", `${first}^{tree}`))
    expect((await save(hub, "ada", project, "main", repo, first, reverted)).status).toBe(200)
    const clone = new Repo(tempDir())
    expect(await clone.net("clone", "-q", remote(project), ".")).toEqual({ status: 0, out: "" })
    expect(clone.try("fsck", "--full")).toEqual({ status: 0, out: "" })
    expect(clone.git("rev-list", "--objects", "HEAD")).toBe(repo.git("rev-list", "--objects", "HEAD"))

    // The same, onto a clone that has part of the history.
    const third = repo.commit({ f: "3", "d/h": "i" })
    const back = repo.commit({ f: "2", "d/h": "h" })
    expect(repo.git("rev-parse", `${back}^{tree}`)).toBe(repo.git("rev-parse", `${changed}^{tree}`))
    expect(third).not.toBe(back)
    await save(hub, "ada", project, "main", repo, reverted, back)
    expect(await clone.net("pull", "-q")).toEqual({ status: 0, out: "" })
    expect(clone.try("fsck", "--full")).toEqual({ status: 0, out: "" })
    expect(clone.git("rev-parse", "HEAD")).toBe(back)
  })
  it("answers a repeated push the same way, even under newer commits", async () => {
    const { project, repo, first, at } = await seeded()
    const chain = [1, 2, 3].map((n) => repo.commit({ n: String(n) }, `offline ${n}`))
    expect((await save(hub, "ada", project, "main", repo, first, chain[2]!)).json.applied).toBe(true)
    const revision = (await call(hub, "ada", "GET", at)).json.revision
    expect((await save(hub, "ada", project, "main", repo, first, chain[2]!)).json).toMatchObject({ applied: false, branch: { head: chain[2] } })
    expect((await save(hub, "ada", project, "main", repo, first, chain[0]!)).json).toMatchObject({ applied: false, branch: { head: chain[2] } })
    expect((await call(hub, "ada", "GET", at)).json.revision).toBe(revision)
  })
  it("refuses stale, unrelated, incomplete and read-only pushes", async () => {
    const { project, repo, first, at } = await seeded()
    const mine = repo.commit({ mine: "1" })
    await save(hub, "ada", project, "main", repo, first, mine)
    repo.git("checkout", "-q", "-b", "other", first)
    const theirs = repo.commit({ theirs: "1" })
    const stale = await save(hub, "ada", project, "main", repo, first, theirs)
    expect([stale.status, stale.json.code, stale.json.details]).toEqual([409, "head_moved", { expected: first, current: mine }])
    const rewrite = await call(hub, "ada", "POST", `${at}/branches/main/push`, { expectedHead: mine, head: theirs })
    expect(rewrite.json.code).toBe("not_fast_forward")
    const gone = "1".repeat(40)
    expect((await call(hub, "ada", "POST", `${at}/branches/main/push`, { expectedHead: mine, head: gone })).json).toMatchObject({ code: "objects_missing", details: { missing: [gone], total: 1 } })
    const forced = await call(hub, "ada", "POST", `${at}/branches/main/push`, { expectedHead: mine, head: theirs, force: true })
    expect(forced.json.branch.head).toBe(theirs)
    const trash = await call(hub, "ada", "GET", `${at}/trash`)
    expect(trash.json.entries).toMatchObject([{ name: "main", head: mine, reason: "replaced" }])
  })
  it("names every missing piece and saves nothing", async () => {
    const { project, repo, first, at } = await seeded()
    const next = repo.commit({ "deep/er/file": "new" })
    const blob = repo.git("rev-parse", `${next}:deep/er/file`)
    const tree = repo.git("rev-parse", `${next}:deep/er`)
    const listed = repo.git("rev-list", "--objects", next, `^${first}`).split("\n").map((l) => l.slice(0, 40))
    const pack = (skip: string) => new Uint8Array(repo.gitBytes(["pack-objects", "--stdout", "-q"], listed.filter((o) => o !== skip).join("\n") + "\n"))
    for (const skip of [blob, tree, repo.git("rev-parse", `${next}^{tree}`)]) {
      const { project: fresh, at: there } = await seeded()
      expect(fresh).not.toBe(project)
      expect((await call(hub, "ada", "POST", `${there}/packs`, pack(skip))).status).toBe(200)
      // `first` differs between projects only by time, so bring it too.
      await call(hub, "ada", "POST", `${there}/packs`, repo.pack(first))
      const push = await call(hub, "ada", "POST", `${there}/branches/x/push`, { expectedHead: null, head: next })
      expect([push.status, push.json.details.missing]).toEqual([409, [skip]])
      expect((await call(hub, "ada", "GET", `${there}/branches/x`)).status).toBe(404)
    }
    expect((await call(hub, "ada", "GET", `${at}/branches/main`)).json.head).toBe(first)
  })
  it("refuses damaged packs and unsafe names without storing", async () => {
    const { repo, at, project } = await seeded()
    const next = repo.commit({ q: "q" })
    const good = repo.pack(next)
    const bad = new Uint8Array(good)
    bad[20]! ^= 1
    expect((await call(hub, "ada", "POST", `${at}/packs`, bad)).json.code).toBe("invalid_pack")
    expect((await call(hub, "ada", "POST", `${at}/packs`, good.slice(0, 40))).json.code).toBe("invalid_pack")
    expect((await call(hub, "ada", "POST", `${at}/packs`, new Uint8Array(0))).json.code).toBe("invalid_pack")
    const before = (await call(hub, "ada", "GET", "/accounts/ada/usage")).json
    const blob = repo.git("rev-parse", `${next}:q`)
    for (const name of [".git", "..", ".GIT"]) {
      const raw = Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(blob, "hex")])
      const tree = repo.gitBytes(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], raw).toString().trim()
      const pack = new Uint8Array(repo.gitBytes(["pack-objects", "--stdout", "-q"], `${tree}\n`))
      expect((await call(hub, "ada", "POST", `/projects/${project}/packs`, pack)).json).toMatchObject({ code: "unsupported_path", details: { path: name } })
    }
    expect((await call(hub, "ada", "GET", "/accounts/ada/usage")).json).toEqual(before)
  })
  it("accepts a tip without its history only when asked", async () => {
    const { project, repo, first } = await seeded()
    const tip = repo.commit({ tip: "1" })
    const shallow = new Repo(tempDir())
    shallow.git("init", "-q")
    shallow.git("fetch", "-q", "--depth=1", `file://${repo.dir}`, "main")
    const other = `${project}s`
    await newProject(hub, "ada", other)
    const pack = new Uint8Array(shallow.gitBytes(["pack-objects", "--revs", "--stdout", "-q"], `${tip}\n`))
    await call(hub, "ada", "POST", `/projects/${other}/packs`, pack)
    const refused = await call(hub, "ada", "POST", `/projects/${other}/branches/main/push`, { expectedHead: null, head: tip })
    expect(refused.json).toMatchObject({ code: "objects_missing", details: { missing: [first] } })
    expect((await call(hub, "ada", "POST", `/projects/${other}/branches/main/push`, { expectedHead: null, head: tip, allowShallow: true })).status).toBe(200)
    expect((await call(hub, "ada", "GET", `/projects/${other}/commits/${tip}`)).json).toMatchObject({ shallow: true, parents: [first] })
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", remote(other), ".")).status).toBe(0)
    expect(clone.git("rev-list", "HEAD")).toBe(tip)
  })
})

describe("branches", () => {
  it("creates from latest main, once per request ID", async () => {
    const { at, first, repo, project } = await seeded()
    const second = repo.commit({ more: "1" })
    await save(hub, "ada", project, "main", repo, first, second)
    const made = await call(hub, "ada", "PUT", `${at}/branches/feat%2Fx`, { requestId: "r" })
    expect([made.status, made.json]).toMatchObject([201, { name: "feat/x", head: second, base: { branch: "main", commit: second, head: second, behind: false }, owner: "ada" }])
    expect((await call(hub, "ada", "PUT", `${at}/branches/feat%2Fx`, { requestId: "r" })).status).toBe(200)
    expect((await call(hub, "ada", "PUT", `${at}/branches/feat%2Fx`, { requestId: "s" })).json.code).toBe("branch_exists")
    const old = await call(hub, "ada", "PUT", `${at}/branches/old`, { requestId: "o", from: { commit: first } })
    expect(old.json).toMatchObject({ head: first, base: { commit: first, head: second, behind: true } })
    expect((await call(hub, "ada", "PUT", `${at}/branches/z`, { requestId: "z", from: { branch: "none" } })).json.code).toBe("branch_not_found")
    for (const name of ["a..b", "a%20b", "-x", "x.lock", "HEAD", ".x"]) expect((await call(hub, "ada", "PUT", `${at}/branches/${name}`, { requestId: "n" })).json.code).toBe("invalid_request")
  })
  it("fast-forwards, merges, and reports conflicts per path", async () => {
    const { at, first, repo, project } = await seeded({ shared: "0", mine: "0", theirs: "0", "d/gone": "0" })
    for (const name of ["ff", "clean", "clash"]) await call(hub, "ada", "PUT", `${at}/branches/${name}`, { requestId: name })
    const head: Record<string, string> = {}
    for (const [name, files] of Object.entries({ clean: { mine: "1", "d/gone": null }, clash: { shared: "me", theirs: null, "new/f": "me", mine: "1" } })) {
      repo.git("checkout", "-q", "--detach", first)
      head[name] = repo.commit(files, name)
      expect((await save(hub, "ada", project, name, repo, first, head[name]!)).status).toBe(200)
    }
    repo.git("checkout", "-q", "main")
    const base = repo.commit({ shared: "main", theirs: "1", new: "file" }, "main moves")
    await save(hub, "ada", project, "main", repo, first, base)
    expect((await call(hub, "ada", "GET", `${at}/branches/ff`)).json.base).toMatchObject({ commit: first, head: base, behind: true })

    expect((await call(hub, "ada", "POST", `${at}/branches/ff/update`, { expectedHead: first })).json).toMatchObject({ status: "fast_forward", branch: { head: base, base: { behind: false } } })
    expect((await call(hub, "ada", "POST", `${at}/branches/ff/update`, { expectedHead: first })).json.status).toBe("current")

    const dry = await call(hub, "ada", "POST", `${at}/branches/clean/update`, { expectedHead: head["clean"], dryRun: true })
    expect(dry.json).toMatchObject({ status: "merged", branch: { head: head["clean"] } })
    const merged = await call(hub, "ada", "POST", `${at}/branches/clean/update`, { expectedHead: head["clean"] })
    expect(merged.json).toMatchObject({ status: "merged", previousHead: head["clean"], branch: { base: { commit: base, behind: false } } })
    const again = await call(hub, "ada", "POST", `${at}/branches/clean/update`, { expectedHead: head["clean"] })
    expect(again.json).toMatchObject({ status: "current", branch: { head: merged.json.branch.head } })
    const local = repo.git("merge-tree", "--write-tree", head["clean"]!, base)
    expect(merged.json.branch.tree).toBe(local)
    expect((await call(hub, "ada", "GET", `${at}/commits/${merged.json.branch.head}`)).json.parents).toEqual([head["clean"], base])

    const clash = await call(hub, "ada", "POST", `${at}/branches/clash/update`, { expectedHead: head["clash"] })
    expect([clash.status, clash.json.code, clash.json.details.mergeBase, clash.json.details.onto]).toEqual([409, "merge_conflict", first, base])
    expect(clash.json.details.conflicts.map((c: { path: string; reason: string }) => `${c.path} ${c.reason}`).sort()).toEqual(["new type_changed", "shared both_modified", "theirs deleted_by_us"])
    expect((await call(hub, "ada", "GET", `${at}/branches/clash`)).json.head).toBe(head["clash"])
  })
  it("deletes only the head it was shown, and restores it", async () => {
    const { at, first, repo, project } = await seeded()
    await call(hub, "ada", "PUT", `${at}/branches/b`, { requestId: "b" })
    const mine = repo.commit({ b: "b" })
    await save(hub, "ada", project, "b", repo, first, mine)
    expect((await call(hub, "ada", "DELETE", `${at}/branches/b?expectedHead=${first}`)).json).toMatchObject({ code: "head_moved", details: { current: mine } })
    expect((await call(hub, "ada", "DELETE", `${at}/branches/b`)).json.code).toBe("invalid_request")
    expect((await call(hub, "ada", "DELETE", `${at}/branches/main?expectedHead=${first}`)).json.code).toBe("default_branch")
    const gone = await call(hub, "ada", "DELETE", `${at}/branches/b?expectedHead=${mine}`)
    expect(gone.json).toMatchObject({ name: "b", head: mine, reason: "deleted" })
    expect(gone.json.recoverableUntil - gone.json.deletedAt).toBe(30 * 86_400_000)
    expect((await call(hub, "ada", "DELETE", `${at}/branches/b?expectedHead=${mine}`)).json).toEqual(gone.json)
    await call(hub, "ada", "PUT", `${at}/branches/b`, { requestId: "b2" })
    expect((await call(hub, "ada", "POST", `${at}/trash/${gone.json.id}/restore`)).json.code).toBe("branch_exists")
    expect((await call(hub, "ada", "POST", `${at}/trash/${gone.json.id}/restore`, { as: "b-old" })).json).toMatchObject({ name: "b-old", head: mine })
    expect((await call(hub, "ada", "POST", `${at}/trash/${gone.json.id}/restore`, { as: "b-old" })).json).toMatchObject({ name: "b-old", head: mine })
    expect((await call(hub, "ada", "POST", `${at}/trash/${gone.json.id}/restore`, { as: "b-3" })).json.code).toBe("trash_not_found")
    const again = await call(hub, "ada", "DELETE", `${at}/branches/b-old?expectedHead=${mine}`)
    expect((await call(hub, "ada", "DELETE", `${at}/trash/${again.json.id}`)).json).toEqual({ id: again.json.id })
    expect((await call(hub, "ada", "DELETE", `${at}/trash/${again.json.id}`)).status).toBe(200)
  })
})

describe("Git clients", () => {
  it("clones, fetches incrementally, pushes, force-pushes, deletes and refuses tags", async () => {
    const { project, repo, first, at } = await seeded()
    const work = new Repo(tempDir())
    expect((await work.net("clone", "-q", remote(project), ".")).status).toBe(0)
    const second = repo.commit({ "dir/c": "c" })
    await save(hub, "ada", project, "main", repo, first, second)
    expect((await work.net("pull", "-q")).status).toBe(0)
    expect(work.git("rev-parse", "HEAD")).toBe(second)

    work.git("checkout", "-q", "-b", "topic")
    const topic = work.commit({ big: "x".repeat(3_000_000) + Math.random(), "dir/c": "cc" })
    const pushed = await work.net("push", "-q", "origin", "topic")
    expect(pushed).toEqual({ status: 0, out: "" })
    expect((await call(hub, "ada", "GET", `${at}/branches/topic`)).json).toMatchObject({ head: topic, base: { branch: "main", commit: second, behind: false } })

    work.git("commit", "-q", "--amend", "-m", "amended")
    expect((await work.net("push", "-q", "origin", "topic")).status).not.toBe(0)
    expect((await work.net("push", "-q", "--force-with-lease", "origin", "topic")).status).toBe(0)
    expect((await call(hub, "ada", "GET", `${at}/trash`)).json.entries).toMatchObject([{ name: "topic", head: topic, reason: "replaced" }])

    work.git("tag", "v1")
    const mixed = await work.net("push", "origin", "v1", "topic:topic2")
    expect(mixed.status).not.toBe(0)
    expect(mixed.out).toContain("only branches can be pushed")
    expect((await call(hub, "ada", "GET", `${at}/branches/topic2`)).status).toBe(200)
    expect((await work.net("push", "-q", "origin", "--delete", "topic2")).status).toBe(0)
    expect((await call(hub, "ada", "GET", `${at}/branches/topic2`)).status).toBe(404)
  })
  it("supports shallow clones and deepening", async () => {
    const { project, repo, first } = await seeded()
    let head = first
    for (let i = 0; i < 5; i++) {
      const next = repo.commit({ i: String(i) })
      await save(hub, "ada", project, "main", repo, head, next)
      head = next
    }
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", "--depth=2", remote(project), ".")).status).toBe(0)
    expect(clone.git("rev-list", "--count", "HEAD")).toBe("2")
    expect((await clone.net("fetch", "-q", "--depth=4")).status).toBe(0)
    expect(clone.git("rev-list", "--count", "HEAD")).toBe("4")
    expect((await clone.net("fetch", "-q", "--unshallow")).status).toBe(0)
    expect(clone.git("rev-list", "--count", "HEAD")).toBe("6")
    expect(clone.try("fsck", "--full").out).not.toContain("missing")
  })
  it("fetches into a shallow clone without a depth", async () => {
    const { project, repo, first } = await seeded()
    const edge = repo.commit({ i: "0" })
    await save(hub, "ada", project, "main", repo, first, edge)
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", "--depth=1", remote(project), ".")).status).toBe(0)
    let head = edge
    const added: Array<string> = []
    for (let i = 1; i < 3; i++) {
      const next = repo.commit({ i: String(i) })
      await save(hub, "ada", project, "main", repo, head, next)
      head = next
      added.unshift(next)
      expect(await clone.net("fetch", "-q")).toEqual({ status: 0, out: "" })
      expect(clone.git("rev-list", "origin/main").split("\n")).toEqual([...added, edge])
    }
    expect(clone.git("rev-parse", "--is-shallow-repository")).toBe("true")
    expect(clone.try("fsck", "--full").status).toBe(0)
    expect((await clone.net("fetch", "-q", "--unshallow")).status).toBe(0)
    expect(clone.git("rev-list", "--count", "origin/main")).toBe("4")
  })
  it("keeps the history behind a shallow edge back, also when the client does not offer that edge", async () => {
    const { project, repo, first } = await seeded()
    const ours = repo.commit({ ours: "1" })
    await save(hub, "ada", project, "main", repo, first, ours)
    repo.git("checkout", "-q", "-b", "side", first)
    const theirs = repo.commit({ theirs: "1" })
    await save(hub, "ada", project, "side", repo, null, theirs)
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", "--depth=1", "--no-single-branch", remote(project), ".")).status).toBe(0)
    repo.git("checkout", "-q", "main")
    repo.git("merge", "-q", "--no-ff", "-m", "merge", "side")
    const merge = repo.git("rev-parse", "HEAD")
    await save(hub, "ada", project, "main", repo, ours, merge)
    // Offers `ours` and not `theirs`, as Git also does when newer commits fill its first round of offers.
    expect(await clone.net("fetch", "-q", "--negotiation-tip=origin/main", "origin", "main")).toEqual({ status: 0, out: "" })
    expect(clone.git("rev-list", "origin/main").split("\n").sort()).toEqual([merge, ours, theirs].sort())
    expect(clone.try("cat-file", "-e", first).status).not.toBe(0)
    expect(clone.try("fsck", "--full").status).toBe(0)
  })
  it("exports to another Git host with the same IDs", async () => {
    const { project, first } = await seeded()
    const mirror = new Repo(tempDir())
    expect((await mirror.net("clone", "-q", "--bare", remote(project), "mirror.git")).status).toBe(0)
    const github = tempDir()
    new Repo(github).git("init", "-q", "--bare", ".")
    mirror.git("-C", "mirror.git", "push", "-q", github, "main")
    expect(new Repo(github).git("rev-parse", "main")).toBe(first)
    const pack = await call(hub, "ada", "POST", `/projects/${project}/pack`, { want: [first], have: [] })
    const sink = new Repo()
    sink.gitBytes(["index-pack", "--stdin", "--strict"], pack.bytes)
    expect(sink.git("cat-file", "-t", first)).toBe("commit")
  })
  it("clones an empty project and rejects a wrong token", async () => {
    await newProject(hub, "ada", "ada/empty")
    const clone = new Repo(tempDir())
    expect((await clone.net("clone", "-q", remote("ada/empty"), ".")).status).toBe(0)
    const denied = await new Repo(tempDir()).net("clone", "-q", hub.url.replace("http://", "http://x:nope@") + "/v1/git/ada/empty.git", ".")
    expect(denied.status).not.toBe(0)
  })
})

describe("tenant isolation", () => {
  it("answers a stranger as if the project did not exist", async () => {
    const { at, first, project, repo } = await seeded({ secret: "s" })
    const blob = repo.git("rev-parse", `${first}:secret`)
    const attempts: Array<[string, string, unknown?]> = [
      ["GET", at], ["GET", `${at}/branches`], ["GET", `${at}/branches/main`], ["GET", `${at}/trees/${first}`], ["GET", `${at}/blobs/${blob}`],
      ["POST", `${at}/blobs/batch`, { oids: [blob] }], ["GET", `${at}/commits/${first}`], ["GET", `${at}/compare?from=${first}&to=${first}`],
      ["POST", `${at}/pack`, { want: [first], have: [] }], ["POST", `${at}/objects/missing`, { oids: [blob] }], ["GET", `${at}/trash`],
      ["POST", `${at}/branches/main/push`, { expectedHead: first, head: first }], ["PUT", `${at}/branches/x`, { requestId: "x" }],
      ["DELETE", `${at}/branches/main?expectedHead=${first}`], ["POST", `${at}/branches/main/update`, { expectedHead: first }], ["POST", `${at}/packs`, repo.pack(first)]
    ]
    const never = "/projects/ada/never"
    for (const [method, path, body] of attempts) {
      const real = await call(hub, "eve", method, path, body)
      const absent = await call(hub, "eve", method, path.replace(at, never), body)
      expect([method, path, real.status, real.json.code]).toEqual([method, path, 404, "project_not_found"])
      expect({ ...absent.json, error: "" }).toEqual({ ...real.json, error: "" })
    }
    expect((await new Repo(tempDir()).net("clone", "-q", remote(project, "eve"), ".")).status).not.toBe(0)
    expect((await call(hub, "eve", "GET", "/accounts/ada/usage")).json.code).toBe("account_forbidden")
    expect((await call(hub, { token: token("ada", ["ada/elsewhere"]) }, "GET", at)).json.code).toBe("project_not_found")
    expect((await call(hub, { token: token("ada", [project]) }, "GET", "/projects")).json.projects.map((p: { project: string }) => p.project)).toEqual([project])
  })
  it("never reveals or lends an object held by another project", async () => {
    const a = await seeded({ secret: "only here" })
    const b = await seeded({ other: "x" })
    const blob = a.repo.git("rev-parse", `${a.first}:secret`)
    expect((await call(hub, "ada", "POST", `${b.at}/objects/missing`, { oids: [blob] })).json.missing).toEqual([blob])
    expect((await call(hub, "ada", "GET", `${b.at}/blobs/${blob}`)).json.code).toBe("object_not_found")
    const tree = b.repo.gitBytes(["mktree", "--missing"], `100644 blob ${blob}\tstolen\n`).toString().trim()
    const commit = b.repo.git("commit-tree", tree, "-p", b.first, "-m", "steal")
    const pack = new Uint8Array(b.repo.gitBytes(["pack-objects", "--stdout", "-q"], `${tree}\n${commit}\n`))
    expect((await call(hub, "ada", "POST", `${b.at}/packs`, pack)).status).toBe(200)
    expect((await call(hub, "ada", "POST", `${b.at}/branches/main/push`, { expectedHead: b.first, head: commit })).json).toMatchObject({ code: "objects_missing", details: { missing: [blob] } })
  })
  it("lets a viewer read and nothing else, and a contributor push but not to main", async () => {
    const { at, first, project, repo } = await seeded()
    await hub.grant("ada", project, "vera", "viewer")
    await hub.grant("ada", project, "carl", "contributor")
    expect((await call(hub, "vera", "GET", "/projects")).json.projects).toMatchObject([{ project, role: "viewer" }])
    expect((await call(hub, "vera", "GET", `${at}/trees/${first}`)).status).toBe(200)
    expect((await call(hub, "vera", "PUT", `${at}/branches/v`, { requestId: "v" })).json.code).toBe("read_only")
    expect((await call(hub, "vera", "POST", `${at}/packs`, repo.pack(first))).json.code).toBe("read_only")
    expect((await call(hub, "carl", "PUT", `${at}/branches/c`, { requestId: "c" })).status).toBe(201)
    const next = repo.commit({ c: "c" })
    expect((await save(hub, "carl", project, "main", repo, first, next)).json.code).toBe("read_only")
    expect((await save(hub, "carl", project, "c", repo, first, next)).json.applied).toBe(true)
  })
})

describe("usage", () => {
  it("charges each distinct content once per account", async () => {
    const actor = "uma"
    const { at, repo, first, project } = await seeded({ one: "12345", copy: "12345", two: "123" }, actor)
    const usage = async () => (await call(hub, actor, "GET", `/accounts/${actor}/usage`)).json
    const start = await usage()
    // Everything stored counts, so nothing is free to keep in a commit message.
    const metadata = ["HEAD", "HEAD^{tree}"].reduce((sum, name) => sum + Number(repo.git("cat-file", "-s", name)), 0)
    expect(start).toMatchObject({ uniqueBytes: 8 + metadata, files: 2, metadataBytes: metadata, metadataObjects: 2 })
    for (let i = 0; i < 20; i++) await call(hub, actor, "PUT", `${at}/branches/b${i}`, { requestId: String(i) })
    await call(hub, actor, "POST", `${at}/packs`, repo.pack(first))
    expect(await usage()).toEqual(start)
    const again = await seeded({ elsewhere: "12345" }, actor)
    const both = await usage()
    expect([both.files, both.uniqueBytes - both.metadataBytes]).toEqual([2, 8])
    const eve = await seeded({ x: "12345" }, "ulf")
    expect(eve.project).not.toBe(again.project)
    const other = (await call(hub, "ulf", "GET", "/accounts/ulf/usage")).json
    expect([other.files, other.uniqueBytes - other.metadataBytes]).toEqual([1, 5])
    expect(await hub.run(hub.fs.auditUsage(actor))).toEqual(await usage())
    expect(project).toBeTruthy()
  })
})

describe("durability", () => {
  it("serves the same data after a restart", async () => {
    const dir = tempDir()
    const one = await startHub({ dir })
    await newProject(one, "ada", "ada/r")
    const repo = new Repo()
    const head = repo.commit({ f: "1" })
    await save(one, "ada", "ada/r", "main", repo, null, head)
    await one.close()
    const two = await startHub({ dir })
    expect((await call(two, "ada", "GET", "/projects/ada/r/branches/main")).json.head).toBe(head)
    expect(listing((await call(two, "ada", "GET", `/projects/ada/r/trees/${head}`)).bytes).entries).toHaveLength(1)
    await two.close()
    expect(nodePath.isAbsolute(dir)).toBe(true)
  })
})

describe("base after push over HTTP", () => {
  for (const base of ["main", "parent"]) {
    for (const { label, tip, common } of histories) {
      it(`${base} / ${label}`, async () => {
        const project = `ada/p${++counter}`
        await newProject(hub, "ada", project)
        const at = `/projects/${project}`
        const client = new Client()
        const ids = history(client)
        const push = async (branch: string, head: string, expectedHead: string | null) => {
          const pack = client.pack(head, expectedHead === null ? [] : [expectedHead])
          expect((await call(hub, "ada", "POST", `${at}/packs`, pack)).status).toBe(200)
          const reply = await call(hub, "ada", "POST", `${at}/branches/${branch}/push`, { head, expectedHead })
          expect(reply.status).toBe(200)
          return reply.json
        }
        await push("main", ids.C1, null)
        if (base !== "main") expect((await call(hub, "ada", "PUT", `${at}/branches/parent`, { requestId: "p" })).status).toBe(201)
        const path = `${at}/branches/work`
        expect((await call(hub, "ada", "PUT", path, { requestId: "w", from: { branch: base } })).status).toBe(201)
        await push(base, ids.B, ids.C1)
        const head = ids[tip]
        const saved = await push("work", head, ids.C1)
        // A lost reply must not move the branch twice or restore the old base.
        const retry = await call(hub, "ada", "POST", `${path}/push`, { head, expectedHead: ids.C1 })
        expect(retry.json).toMatchObject({ applied: false, branch: { revision: saved.branch.revision } })
        const current = await call(hub, "ada", "GET", path)
        expect(current.json).toMatchObject({ head, base: { branch: base, commit: ids[common], head: ids.B, behind: common !== "B" } })
        expect(retry.json.branch).toEqual(current.json)
      })
    }
  }
})

describe("filtered pages and renamed restores", () => {
  it("resumes after the last visible project and validates the same page on a retry", async () => {
    const actor = "paged"
    for (const name of ["a", "b", "c", "d", "e", "f", "g"]) await newProject(hub, actor, actor + "/" + name)
    const scoped = { token: token(actor, ["paged/f", "paged/c"]) }
    const one = await call(hub, scoped, "GET", "/projects?limit=1")
    expect(one.json).toMatchObject({ projects: [{ project: "paged/c" }], next: "paged/c" })
    expect((await call(hub, scoped, "GET", "/projects?limit=1&known=" + one.json.version)).status).toBe(304)
    const two = await call(hub, scoped, "GET", "/projects?limit=1&after=" + encodeURIComponent(one.json.next))
    expect(two.json).toMatchObject({ projects: [{ project: "paged/f" }], next: null })
    expect(two.json.version).not.toBe(one.json.version)
  })

  it.each(["dev", "copy", "fix"])("restores as %s without making the branch its own base", async (as) => {
    const { at, first, project, repo } = await seeded()
    expect((await call(hub, "ada", "PUT", at + "/branches/dev", { requestId: "dev" })).status).toBe(201)
    expect((await call(hub, "ada", "PUT", at + "/branches/fix", { requestId: "fix", from: { branch: "dev" } })).status).toBe(201)
    const head = repo.commit({ a: "changed" }, "fix")
    expect((await save(hub, "ada", project, "fix", repo, first, head)).status).toBe(200)
    const gone = await call(hub, "ada", "DELETE", at + "/branches/fix?expectedHead=" + head)
    expect((await call(hub, "ada", "DELETE", at + "/branches/dev?expectedHead=" + first)).status).toBe(200)
    const restore = () => call(hub, "ada", "POST", at + "/trash/" + gone.json.id + "/restore", { as })
    const result = await restore()
    expect(result.status).toBe(200)
    const base = as === "dev" ? null : { branch: "dev", commit: first, head: null, behind: false }
    expect(result.json).toMatchObject({ name: as, head, base })
    expect((await restore()).json).toEqual(result.json)
    expect((await call(hub, "ada", "GET", at + "/branches/" + as)).json).toEqual(result.json)
  })
})
