import { randomBytes } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { call, newProject, removeTempDirs, Repo, save, SECRET, tempDir, token } from "./support/fsHarness.ts"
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
  }, 60_000)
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
