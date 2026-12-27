import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { decodeSfs1Manifest } from "../src/index.ts"
import { startHub, type TestHub } from "./support/fsHarness.ts"

type Manager = "pnpm" | "bun"
let hub: TestHub
beforeAll(async () => { hub = await startHub() })
afterAll(async () => { await hub.close() })

function register(manager: Manager, key: string, os: string, arch: string, ...paths: string[]) {
  return hub.run(hub.vcs.registerPackageStore({
    manager, key, os, arch, lockfileHash: key,
    entries: paths.map((path) => ({ kind: "dir", path, mode: 0o40755, size: 0, sha256: "0".repeat(64) }))
  }))
}

const url = (manager: Manager, key: string) => hub.url + "/v1/stores/" + manager + "/" + key + "/tree.sfs1"
async function read(manager: Manager, key: string) {
  const response = await fetch(url(manager, key))
  expect(response.status).toBe(200)
  return {
    tag: response.headers.get("etag"),
    cache: response.headers.get("cache-control"),
    paths: decodeSfs1Manifest(new Uint8Array(await response.arrayBuffer())).map(e => e.path)
  }
}

describe.each(["pnpm", "bun"] as const)("%s manifest publication", (manager) => {
  it.each([["linux", "x64-musl"], ["nonstandard", "v2.0"], ["OS-2", "ARM_64"]])(
    "revalidates the exact %s-%s alias and latest when the tree changes", async (os, arch) => {
      const alias = os + "-" + arch
      const key = "original-" + alias
      await register(manager, key, os, arch, "first")
      const first = await read(manager, alias)
      expect(first.tag).toMatch(/^"[0-9a-f]{64}"$/)
      expect(first.cache).toBe("public, no-cache")
      expect(await read(manager, "latest")).toEqual(first)
      await register(manager, "next-" + alias, os, arch, "second")
      const second = await read(manager, alias)
      expect(second.tag).not.toBe(first.tag)
      expect(second).toMatchObject({ paths: ["second"], cache: "public, no-cache" })
      expect(await read(manager, "latest")).toEqual(second)
      expect(await read(manager, key)).toEqual({ ...first, cache: "public, max-age=31536000, immutable" })
    })

  it("does not overwrite a pin that looks like another platform", async () => {
    await register(manager, "linux-x64", "darwin", "arm64", "pinned")
    const before = await read(manager, "linux-x64")
    expect(before.cache).toBe("public, max-age=31536000, immutable")
    const latest = await read(manager, "latest")
    await expect(register(manager, "linuxbuild", "linux", "x64", "later")).rejects.toMatchObject({ _tag: "HubConflictError" })
    expect(await read(manager, "linux-x64")).toEqual(before)
    expect(await read(manager, "latest")).toEqual(latest)
    const miss = await fetch(url(manager, "linuxbuild"))
    expect(miss.status).toBe(404)
    await miss.arrayBuffer()
  })

  it("does not treat an alias as a pin even for the same manifest", async () => {
    await register(manager, "first", "linux", "arm64", "same")
    await expect(register(manager, "linux-arm64", "other", "host", "same")).rejects.toMatchObject({ _tag: "HubConflictError" })
    await register(manager, "second", "linux", "arm64", "changed")
    expect((await read(manager, "linux-arm64")).paths).toEqual(["changed"])
  })

  it("does not conflate two platforms that spell the same alias", async () => {
    await register(manager, "build1", "my-os", "x", "old")
    await expect(register(manager, "build2", "my", "os-x", "new")).rejects.toMatchObject({ _tag: "HubConflictError" })
    expect((await read(manager, "my-os-x")).paths).toEqual(["old"])
  })

  it("preserves bytes on the existing direct API and accepts a repeated pin", async () => {
    const original = await register(manager, "fixed", "linux", "test", "fixed")
    const again = await register(manager, "fixed", "linux", "test", "fixed")
    expect(again.manifestSha256).toBe(original.manifestSha256)
    const latest = await hub.run(hub.vcs.getPackageStoreSfs1(manager))
    expect(await hub.run(hub.vcs.getPackageStoreSfs1(manager, "fixed"))).toEqual(latest)
    await expect(register(manager, "fixed", "linux", "test", "replacement")).rejects.toMatchObject({ _tag: "HubConflictError" })
    expect((await read(manager, "linux-test")).paths).toEqual(["fixed"])
  })

  it("elects one winner when a pin and an alias race for the same key", async () => {
    const choices = [
      register(manager, "racing-key", "a", "b", "pin"),
      register(manager, "racing-store", "racing", "key", "alias")
    ]
    const results = await Promise.allSettled(choices)
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"])
    const rejected = results.find((r) => r.status === "rejected")
    expect(rejected?.reason).toMatchObject({ _tag: "HubConflictError" })
    const pinWon = results[0]!.status === "fulfilled"
    const actual = await read(manager, "racing-key")
    expect(actual.paths).toEqual([pinWon ? "pin" : "alias"])
    expect(actual.cache).toBe(pinWon ? "public, max-age=31536000, immutable" : "public, no-cache")
    const miss = await fetch(url(manager, pinWon ? "racing-store" : "a-b"))
    expect(miss.status).toBe(404)
    await miss.arrayBuffer()
  })

  it("recognizes legitimate pinned names even for known operating systems", async () => {
    const names = ["darwin-archive", "win32-preview", "aix-stage", "linux-test_123"]
    for (const key of names) {
      await register(manager, key, "archive", "stable", key)
      expect((await read(manager, key)).cache).toBe("public, max-age=31536000, immutable")
    }
  })

  it.each([
    { key: "nested", paths: ["a/b/c"], expected: ["a", "a/b", "a/b/c"] },
    { key: "dupe", paths: ["a", "a", "a/b"], expected: ["a", "a/b"] },
    { key: "empty", paths: [], expected: [] }
  ])("reports canonical entry counts for $key trees", async ({ key, paths, expected }) => {
    const record = await register(manager, key, "count", "test", ...paths)
    expect((await read(manager, key)).paths).toEqual(expected)
    expect(record.entryCount).toBe(expected.length)
  })
})
