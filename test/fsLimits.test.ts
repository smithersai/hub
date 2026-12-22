/** Each limit holds exactly at its bound and answers its own code one past it. */
import { randomBytes } from "node:crypto"
import { gzipSync } from "node:zlib"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS, WORKER_FS_LIMITS } from "../src/index.ts"
import { writePack } from "../src/internal/gitPack.ts"
import { Client, openFs, Stores } from "./support/fsWorld.ts"
import { call, newProject, removeTempDirs, Repo, save, startHub, type TestHub, token } from "./support/fsHarness.ts"

const LIMITS = { packBytes: 60_000, packObjects: 40, objectBytes: 30_000, deltaPackInflatedBytes: 50_000, batchBlobs: 3, batchBytes: 1_000, missingOids: 5, pageEntries: 4, pageRows: 3, pushCommits: 4, pushObjects: 30 }
let hub: TestHub
beforeAll(async () => {
  hub = await startHub({ limits: LIMITS })
  await newProject(hub, "ada", "ada/p")
})
afterAll(async () => {
  await hub.close()
  removeTempDirs()
})
const at = "/projects/ada/p"
const upload = (pack: Uint8Array) => call(hub, "ada", "POST", `${at}/packs`, pack)
const blob = (n: number) => ({ kind: "blob" as const, bytes: randomBytes(n) })
const outcome = (r: { status: number; json: { code?: string; details?: { limit?: number } } }) => [r.status, r.json.code, r.json.details?.limit]

describe("limits", () => {
  it("publishes the ones in force", async () => {
    expect((await call(hub, "ada", "GET", "")).json.limits).toEqual({ ...DEFAULT_FS_LIMITS, ...LIMITS })
    for (const [name, value] of Object.entries(WORKER_FS_LIMITS)) expect(value).toBeLessThanOrEqual(DEFAULT_FS_LIMITS[name as keyof typeof LIMITS])
  })
  it("bounds a pack's bytes, objects and object size", async () => {
    expect((await upload(writePack([blob(30_000)]))).status).toBe(200)
    expect(outcome(await upload(writePack([blob(30_001)])))).toEqual([413, "object_too_large", 30_000])
    expect((await upload(writePack(Array.from({ length: 40 }, () => blob(9))))).status).toBe(200)
    expect(outcome(await upload(writePack(Array.from({ length: 41 }, () => blob(9)))))).toEqual([413, "pack_too_large", 40])
    const overhead = writePack([blob(29_000), blob(29_000)]).byteLength - 58_000
    expect((await upload(writePack([blob(29_990), blob(60_000 - 29_990 - overhead)]))).status).toBe(200)
    const past = writePack([blob(30_000), blob(30_000)])
    expect(past.byteLength).toBeGreaterThan(60_000)
    expect(outcome(await upload(past))).toEqual([413, "pack_too_large", 60_000])
  })
  it("bounds what a pack with deltas inflates to, and takes the same objects without deltas", async () => {
    const repo = new Repo()
    const text = Array.from({ length: 1_400 }, (_, i) => `row ${i} ${(i * 7919) % 1000}`)
    let head = ""
    for (let i = 0; i < 4; i++) {
      text[i * 100] = `edit ${i}`
      head = repo.commit({ f: text.join("\n") })
    }
    expect(outcome(await upload(repo.pack(head, [], "--window=10")))).toEqual([413, "pack_too_large", 50_000])
    expect((await upload(repo.pack(head, [], "--window=0", "--no-reuse-delta"))).status).toBe(200)
  })
  it("bounds a push's new commits and objects, and accepts the same work in steps", async () => {
    await newProject(hub, "ada", "ada/steps")
    const repo = new Repo()
    const chain = Array.from({ length: 5 }, (_, i) => repo.commit({ [`f${i}`]: String(i) }))
    const there = "/projects/ada/steps"
    for (const [i, oid] of chain.entries()) await call(hub, "ada", "POST", `${there}/packs`, repo.pack(oid, i === 0 ? [] : [chain[i - 1]!]))
    const push = (expectedHead: string | null, head: string) => call(hub, "ada", "POST", `${there}/branches/main/push`, { expectedHead, head })
    expect(outcome(await push(null, chain[4]!))).toEqual([413, "push_too_large", 4])
    expect((await push(null, chain[3]!)).status).toBe(200)
    expect((await push(chain[3]!, chain[4]!)).status).toBe(200)
    const wide = repo.commit(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`w${i}`, `w${i}`])))
    expect(outcome(await save(hub, "ada", "ada/steps", "main", repo, chain[4]!, wide))).toEqual([413, "push_too_large", 30])
  })
  it("bounds batches and pages", async () => {
    await newProject(hub, "ada", "ada/pages")
    const repo = new Repo()
    const head = repo.commit({ a: "a".repeat(500), b: "b".repeat(500), c: "c", d: "d", e: "e" })
    await save(hub, "ada", "ada/pages", "main", repo, null, head)
    const there = "/projects/ada/pages"
    const oid = (path: string) => repo.git("rev-parse", `${head}:${path}`)
    const batch = (...paths: Array<string>) => call(hub, "ada", "POST", `${there}/blobs/batch`, { oids: paths.map(oid) })
    expect((await batch("a", "b")).status).toBe(200)
    expect(outcome(await batch("a", "b", "c"))).toEqual([413, "batch_too_large", 1_000])
    expect(outcome(await batch("c", "d", "e", "c"))).toEqual([413, "batch_too_large", 3])
    const ask = (n: number) => call(hub, "ada", "POST", `${there}/objects/missing`, { oids: Array.from({ length: n }, (_, i) => String(i).repeat(40).slice(0, 40)) })
    expect((await ask(5)).json.missing).toHaveLength(5)
    expect(outcome(await ask(6))).toEqual([413, "batch_too_large", 5])
    const page = Buffer.from((await call(hub, "ada", "GET", `${there}/trees/${head}?limit=999999`)).bytes)
    expect([page.readUInt32LE(8), page.readUInt32LE(12)]).toEqual([4, 1])
    for (let i = 0; i < 4; i++) await call(hub, "ada", "PUT", `${there}/branches/b${i}`, { requestId: String(i) })
    expect((await call(hub, "ada", "GET", `${there}/branches?limit=50`)).json.branches).toHaveLength(3)
    expect((await call(hub, "ada", "GET", `${there}/branches?limit=-1`)).json.code).toBe("invalid_request")
  })
  it("refuses an oversized JSON body and an unreadable one", async () => {
    expect((await call(hub, "ada", "POST", `${at}/objects/missing`, { oids: ["x".repeat(1_100_000)] })).status).toBe(413)
    for (const body of ["{", "[]", "null"]) {
      const r = await fetch(`${hub.url}/v1/fs${at}/objects/missing`, { method: "POST", headers: { authorization: `Bearer ${token("ada")}` }, body })
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([400, "invalid_request"])
    }
  })
  it("does not inflate a gzip bomb sent to the Git endpoint", async () => {
    const r = await fetch(`${hub.url}/v1/git/ada/p.git/git-upload-pack`, {
      method: "POST",
      headers: { authorization: `Bearer ${token("ada")}`, "content-encoding": "gzip", "git-protocol": "version=2" },
      body: gzipSync(Buffer.alloc(64 * 1024 * 1024))
    })
    expect(r.status).toBe(400)
  })
})

describe("projects that predate Git storage", () => {
  it("shows them, refuses to open them, and hides Git projects from the old routes", async () => {
    const old = await startHub()
    const auth = { authorization: `Bearer ${token("ada")}` }
    await old.legacy("ada", "acme", "old")
    await old.run(old.vcs.grantRole({ actor: "ada", repoId: "acme/old", targetActor: "bob", role: "viewer" }))
    // An index row written before this release does not exist; the first read builds it.
    expect((await call(old, "bob", "GET", "/projects")).json.projects).toEqual([
      { project: "acme/old", account: "acme", name: "old", format: "snapshot", visibility: "private", role: "viewer", defaultBranch: "main", revision: null, branches: null }
    ])
    expect((await call(old, "ada", "GET", "/projects/acme/old/branches")).json.code).toBe("snapshot_project")
    expect((await call(old, "bob", "POST", "/projects", { project: "acme/mine", requestId: "x" })).json.code).toBe("account_forbidden")
    await old.run(old.fs.createAccount("acme", "ada"))
    await newProject(old, "ada", "acme/new")
    const repos = (await (await fetch(`${old.url}/v1/repos`, { headers: auth })).json()) as { repos: Array<{ id: string }> }
    expect(repos.repos.map((r) => r.id)).toEqual(["acme/old"])
    const requests: Array<[string, string, unknown?]> = [
      ["GET", "/v1/repos/acme/new/refs/main"],
      ["GET", `/v1/repos/acme/new/commits/${"a".repeat(40)}`],
      ["GET", `/v1/repos/acme/new/commits/${"a".repeat(40)}/tree.sfs1`],
      ["POST", "/v1/repos/acme/new/commits", { targetRef: "main", message: "m", delta: [] }],
      ["POST", "/v1/repos/acme/new/stacks", { name: "s" }],
      ["POST", "/v1/sandboxes", { mounts: [{ repoId: "acme/new" }] }]
    ]
    for (const [method, path, body] of requests) {
      const r = await fetch(`${old.url}${path}`, { method, headers: auth, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
      expect([path, r.status, ((await r.json()) as { tag: string }).tag]).toEqual([path, 400, "HubInvalidInputError"])
    }
    await old.close()
  })
  it("indexes memberships written before the index existed", async () => {
    const stores = new Stores()
    const put = (ns: string, key: string, value: unknown) => stores.meta.set(`${ns}\u0000${key}`, JSON.stringify(value))
    for (let i = 0; i < 1_200; i++) {
      const id = `acme/r${String(i).padStart(4, "0")}`
      put("repo", id, { id, org: "acme", name: id.slice(5), defaultBranch: "main", visibility: "private", createdAt: 1 })
      put("acl", `${id}:${i % 2 === 0 ? "ada" : "bob:b"}`, { role: "contributor" })
    }
    const fs = await openFs(stores)
    const seen: Array<string> = []
    for (let after: string | undefined; ; ) {
      const page = await Effect.runPromise(fs.listProjects({ actor: "bob:b" }, { after, limit: 250 }))
      seen.push(...page.projects.map((p) => p.project))
      if (page.next === null) break
      after = page.next
    }
    expect(seen).toHaveLength(600)
    expect(new Set(seen).size).toBe(600)
  })
  it("answers 404 for the new routes on a Hub without them", async () => {
    const bare = await startHub({ withoutFs: true })
    const r = await fetch(`${bare.url}/v1/fs`)
    expect([[401, 404].includes(r.status), r.headers.get("x-sfs-protocol")]).toEqual([true, null])
    await bare.close()
  })
})

describe("a wide history", () => {
  it("pushes, lists and exports 30,000 files in 300 folders", async () => {
    const stores = new Stores()
    const fs = await openFs(stores)
    const ada = { actor: "ada" }
    const git = new Client()
    await Effect.runPromise(fs.createProject(ada, { project: "ada/p", requestId: "p" }))
    const head = git.commit(Object.fromEntries(Array.from({ length: 30_000 }, (_, i) => [`d${i % 300}/f${i}`, `file ${i}`])), [])
    const all = [...git.reach(head)].map((oid) => git.objects.get(oid)!)
    for (let i = 0; i < all.length; i += 20_000) await Effect.runPromise(fs.uploadPack(ada, "ada/p", writePack(all.slice(i, i + 20_000))))
    await Effect.runPromise(fs.push(ada, "ada/p", "main", { expectedHead: null, head }))
    let count = 0
    for (let after: string | undefined; ; ) {
      const page = Buffer.from(await Effect.runPromise(fs.readTree(ada, "ada/p", head, { depth: "all", after })))
      count += page.readUInt32LE(8)
      if (page.readUInt32LE(12) === 0) break
      let offset = 16
      for (let i = 0; i < page.readUInt32LE(8) - 1; i++) offset += 67 + page.readUInt16LE(offset + 65)
      after = page.subarray(offset + 67).toString()
    }
    expect(count).toBe(30_300)
    expect((await Effect.runPromise(fs.exportPack(ada, "ada/p", { want: [head], have: [] }))).objects).toBe(all.length)
  }, 60_000)
})
