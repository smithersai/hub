import { randomBytes } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { WORKER_FS_LIMITS } from "../src/index.ts"
import { call, newProject, removeTempDirs, Repo, save, SECRET, storeLarge, tempDir, token } from "./support/fsHarness.ts"
import { writePack } from "../src/internal/gitPack.ts"
import { fileId } from "./support/largeFile.ts"
import { startWorkerd } from "./support/workerd.ts"

let hub: Awaited<ReturnType<typeof startWorkerd>>
beforeAll(async () => {
  hub = await startWorkerd(SECRET)
}, 120_000)
afterAll(async () => {
  await hub?.close()
  removeTempDirs()
})

describe("inside workerd", () => {
  it("imports, deltas, clones, updates, and restores with the same object IDs", async () => {
    await newProject(hub, "ada", "ada/w")
    const repo = new Repo()
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`)
    const first = repo.commit({ "big.txt": lines.join("\n"), "d/noise": randomBytes(200_000).toString("base64"), "d/e/f": "x" })
    expect((await save(hub, "ada", "ada/w", "main", repo, null, first)).json).toMatchObject({ applied: true })
    lines[250] = "edited"
    const second = repo.commit({ "big.txt": lines.join("\n") })
    const thin = repo.pack(second, [first])
    expect(thin.byteLength).toBeLessThan(1_000)
    expect((await save(hub, "ada", "ada/w", "main", repo, first, second)).json).toMatchObject({ applied: true, branch: { head: second } })

    const clone = new Repo(tempDir())
    const cloned = await clone.net("clone", "-q", `${hub.url.replace("http://", `http://x:${token("ada")}@`)}/v1/git/ada/w.git`, ".")
    expect(cloned).toEqual({ status: 0, out: "" })
    expect(clone.git("rev-parse", "HEAD")).toBe(second)
    expect(clone.try("fsck", "--full").status).toBe(0)
    clone.git("checkout", "-q", "-b", "topic")
    const topic = clone.commit({ "new.txt": "n".repeat(2_000_000) })
    expect((await clone.net("push", "-q", "origin", "topic")).status).toBe(0)

    const third = repo.commit({ other: "o" })
    await save(hub, "ada", "ada/w", "main", repo, second, third)
    const at = "/projects/ada/w/branches/topic"
    const updated = await call(hub, "ada", "POST", `${at}/update`, { expectedHead: topic })
    expect(updated.json).toMatchObject({ status: "merged", branch: { base: { commit: third, behind: false } } })
    const head = updated.json.branch.head
    const gone = await call(hub, "ada", "DELETE", `${at}?expectedHead=${head}`)
    expect((await call(hub, "ada", "GET", "/projects/ada/w/branches")).json.branches).toHaveLength(1)
    expect((await call(hub, "ada", "POST", `/projects/ada/w/trash/${gone.json.id}/restore`)).json.head).toBe(head)
    expect((await call(hub, "eve", "GET", at)).json.code).toBe("project_not_found")
    // The old routes run in the directory object, which has no Git project to refuse. A member is told what a stranger is.
    for (const actor of ["ada", "eve"]) {
      for (const path of ["ada/w", "ada/never"]) {
        const old = await fetch(`${hub.url}/v1/repos/${path}/refs/main`, { headers: { authorization: `Bearer ${token(actor)}` } })
        expect([actor, path, old.status]).toEqual([actor, path, 404])
      }
    }
  }, 60_000)
  it("keeps two accounts in separate objects, and only the catalog in the directory", async () => {
    const rows = async (path: string) => (await (await fetch(`${hub.url}/test/rows/${path}`)).json()) as Array<string>
    const admin = async (path: string) => (await fetch(`${hub.url}/test/${path}`)).status
    await newProject(hub, "bea", "bea/app")
    const repo = new Repo()
    const head = repo.commit({ only: "bea" })
    await save(hub, "bea", "bea/app", "main", repo, null, head)
    const [adas, beas, shared] = [await rows("account/ada"), await rows("account/bea"), await rows("directory")]
    expect(adas.filter((row) => /\bbea\b/.test(row))).toEqual([])
    expect(beas.filter((row) => /\bada\b/.test(row))).toEqual([])
    expect(beas).toContain(`fs_object bea/${head}`)
    expect(new Set(shared.map((row) => row.split(" ")[0]))).toEqual(new Set(["fs_member", "fs_owner", "fs_project"]))

    // One catalog over both, by way of the directory.
    expect((await call(hub, "ada", "PUT", "/projects/ada/w/members/bea", { role: "viewer" })).status).toBe(200)
    const listed = async (actor: string) => (await call(hub, actor, "GET", "/projects")).json.projects.map((p: { project: string; role: string; branches: number }) => [p.project, p.role, p.branches])
    expect(await listed("bea")).toEqual([["ada/w", "viewer", 2], ["bea/app", "maintainer", 1]])
    expect((await call(hub, "bea", "GET", "/projects?limit=1")).json).toMatchObject({ projects: [{ project: "ada/w" }], next: "ada/w" })
    expect(await rows("directory")).toContain("fs_member bea|ada/w")
    await call(hub, "ada", "DELETE", "/projects/ada/w/members/bea")
    expect(await rows("directory")).not.toContain("fs_member bea|ada/w")
    expect(await listed("bea")).toEqual([["bea/app", "maintainer", 1]])

    // An account that is nobody's name exists once a trusted call makes it, and moves whole.
    expect((await call(hub, "ada", "POST", "/projects", { project: "acme/x", requestId: "1" })).json.code).toBe("account_forbidden")
    expect(await admin("createAccount/acme/ada")).toBe(200)
    await newProject(hub, "ada", "acme/x")
    expect(await admin("transferAccount/acme/ada/bea")).toBe(200)
    expect(await admin("transferAccount/acme/ada/bea")).toBe(200)
    expect(await admin("transferAccount/acme/ada/eve")).toBe(500)
    expect((await call(hub, "ada", "GET", "/projects/acme/x")).json.code).toBe("project_not_found")
    expect(await listed("bea")).toEqual([["acme/x", "maintainer", 0], ["bea/app", "maintainer", 1]])
    expect(await listed("ada")).toEqual([["ada/w", "maintainer", 2]])
  }, 60_000)
  it("never forwards an internal path, a claimed account header or an unsigned request to an account", async () => {
    const auth = { authorization: `Bearer ${token("eve")}`, "x-smithers-hub-account": "ada" }
    for (const path of ["/internal/transferAccount", "//internal/transferAccount", "/v1/../internal/transferAccount", "/v1/fs/projects/ada/../../../../internal/transferAccount"]) {
      const r = await fetch(`${hub.url}${path}`, { method: "POST", headers: auth, body: JSON.stringify({ account: "ada", from: "ada", to: "eve" }) })
      expect([path, r.status]).toEqual([path, 404])
    }
    // Calls the directory object does answer, when another object makes them.
    for (const [call, input] of [["addMember", { actor: "eve", project: "ada/w" }], ["setOwner", { account: "ada", owner: "eve" }], ["addProject", { project: "ada/fake", owner: "eve" }]] as const) {
      expect([call, (await fetch(`${hub.url}/internal/${call}`, { method: "POST", headers: auth, body: JSON.stringify(input) })).status]).toEqual([call, 404])
    }
    const shared = (await (await fetch(`${hub.url}/test/rows/directory`)).json()) as Array<string>
    expect(shared.filter((row) => /eve|fake/.test(row))).toEqual([])
    const stolen = await fetch(`${hub.url}/v1/fs/projects/eve/x`, { headers: auth })
    expect([stolen.status, ((await stolen.json()) as { code: string }).code]).toEqual([404, "project_not_found"])
    expect((await fetch(`${hub.url}/v1/fs/projects/nobody/x`)).status).toBe(401)
    expect((await call(hub, "eve", "GET", "/projects/nobody/x")).json.code).toBe("project_not_found")
    expect(await (await fetch(`${hub.url}/test/rows/account/nobody`)).json()).toEqual([])
    expect((await call(hub, "ada", "GET", "/projects/ada/w")).status).toBe(200)
  })
  it("stores and serves a 100 MiB file within a Worker's 128 MB, and refuses one byte more", async () => {
    const size = 100 * 1024 * 1024
    expect((await call(hub, "ada", "GET", "")).json.limits).toMatchObject({ fileBytes: size, partBytes: 4 * 1024 * 1024 })
    const storing = await hub.memory()
    const sent = await storeLarge(hub, "ada", "ada/w", size, 1)
    const stored = await storing.stop()
    expect(sent.reply.json).toEqual({ oid: sent.oid, size })
    const reading = await hub.memory()
    const back = await call(hub, "ada", "GET", `/projects/ada/w/blobs/${sent.oid}`)
    const read = await reading.stop()
    expect([back.bytes.byteLength, fileId(back.bytes)]).toEqual([size, sent.oid])
    for (const { peak, samples } of [stored, read]) {
      expect(samples).toBeGreaterThan(20)
      expect(peak).toBeLessThan(128_000_000)
    }
    expect((await storeLarge(hub, "ada", "ada/w", size + 1, 2)).reply.json.code).toBe("object_too_large")
  }, 120_000)
  it("stores a pack near the limit and refuses one byte more", async () => {
    const limit = (await call(hub, "ada", "GET", "")).json.limits.packBytes
    expect(limit).toBe(16 * 1024 * 1024)
    const bad = await call(hub, "ada", "POST", "/projects/ada/w/packs", new Uint8Array(limit + 1))
    expect([bad.status, bad.json.code]).toEqual([413, "pack_too_large"])
    const repo = new Repo()
    const head = repo.commit(Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`r${i}`, randomBytes(780_000).toString("latin1")])))
    const pack = repo.pack(head)
    expect(pack.byteLength).toBeGreaterThan(12 * 1024 * 1024)
    expect((await call(hub, "ada", "POST", "/projects/ada/w/packs", pack)).status).toBe(200)
  }, 60_000)
})

describe("a deployment's own settings", () => {
  let own: Awaited<ReturnType<typeof startWorkerd>>
  beforeAll(async () => {
    own = await startWorkerd(SECRET, { COLLECT_EVERY_MS: 300, FS_LIMITS: { packObjects: 5 } })
  }, 60_000)
  afterAll(() => own?.close())
  it("change only the limits they name, in what is published and in what an account accepts", async () => {
    expect((await call(own, "bob", "GET", "")).json.limits).toMatchObject({ ...WORKER_FS_LIMITS, packObjects: 5 })
    await newProject(own, "bob", "bob/p")
    const upload = async (count: number, bytes: Uint8Array) => (await call(own, "bob", "POST", "/projects/bob/p/packs", writePack(Array.from({ length: count }, () => ({ kind: "tree" as const, bytes }))))).json.code
    expect(await upload(6, new Uint8Array(0))).toBe("pack_too_large")
    // A Worker's folder limit is a quarter of Node's, and nobody named it.
    expect(await upload(1, new Uint8Array(WORKER_FS_LIMITS.treeBytes + 1))).toBe("object_too_large")
  })
  it("start an alarm that collects every project of an account in turn, with no request", async () => {
    const objects = async () => ((await (await fetch(`${own.url}/test/rows/account/ada`)).json()) as Array<string>).filter((row) => row.startsWith("fs_object")).length
    let kept = 0
    for (const project of ["ada/one", "ada/two", "ada/three"]) {
      const repo = new Repo()
      await newProject(own, "ada", project)
      await save(own, "ada", project, "main", repo, null, repo.commit({ kept: project }))
      await call(own, "ada", "POST", `/projects/${project}/packs`, repo.pack(repo.commit({ stray: project })))
      kept += 3
    }
    expect(await objects()).toBeGreaterThan(kept)
    await fetch(`${own.url}/test/age/ada`)
    for (let i = 0; i < 200 && (await objects()) !== kept; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await objects()).toBe(kept)
    for (const project of ["one", "two", "three"]) expect((await call(own, "ada", "GET", `/projects/ada/${project}/branches/main`)).status).toBe(200)
  }, 60_000)
})
