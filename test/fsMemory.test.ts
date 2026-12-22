/**
 * What an upload really holds, garbage excluded, under the limits of a Cloudflare Worker. Memory is
 * read inside every call to zlib and to the stores, because unpacking never waits long enough for
 * anything outside to look.
 */
import { randomBytes } from "node:crypto"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { DatabaseSync } from "node:sqlite"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS, WORKER_FS_LIMITS } from "../src/index.ts"
import { encodeTree } from "../src/internal/gitObject.ts"
import { writePack } from "../src/internal/gitPack.ts"
import { deltaPack } from "./support/deltaPack.ts"
import { startHub, tempDir, removeTempDirs, type TestHub } from "./support/fsHarness.ts"

const MiB = 1024 * 1024
const { packBytes, bytesAtOnce, deltaPackInflatedBytes } = WORKER_FS_LIMITS
const zlib = createRequire(import.meta.url)("node:zlib") as Record<string, (...args: Array<never>) => Uint8Array>
const real = { inflateSync: zlib["inflateSync"]!, deflateSync: zlib["deflateSync"]! }
const { exec } = DatabaseSync.prototype
let collect: () => void
let watching: { readonly idle: number; peak: number } | undefined

const inUse = (): number => {
  // Buffers are given back a collection after the one that finds them.
  for (let i = 0; i < 3; i++) collect()
  const { heapUsed, external } = process.memoryUsage()
  return heapUsed + external
}
const look = (): void => {
  if (watching !== undefined) watching.peak = Math.max(watching.peak, inUse() - watching.idle)
}

let hub: TestHub
beforeAll(async () => {
  setFlagsFromString("--expose-gc")
  collect = runInNewContext("gc") as () => void
  for (const [name, run] of Object.entries(real)) {
    zlib[name] = (...args) => {
      const out = run(...args)
      // Small objects are many, and none of them is a peak.
      if (out.byteLength > MiB) look()
      return out
    }
  }
  syncBuiltinESMExports()
  // Transactions begin and end here, with every row they write in memory.
  DatabaseSync.prototype.exec = function (sql) {
    look()
    return exec.call(this, sql)
  }
  hub = await startHub({ dir: tempDir(), limits: { ...DEFAULT_FS_LIMITS, ...WORKER_FS_LIMITS } })
  await hub.run(hub.fs.createProject({ actor: "ada" }, { project: "ada/p", requestId: "p" }))
  await hub.run(hub.fs.createProject({ actor: "ada" }, { project: "ada/q", requestId: "q" }))
  for (const project of ["ada/p", "ada/q"]) for (const actor of ["bob", "cal", "dee"]) await hub.grant("ada", project, actor, "contributor")
})
afterAll(async () => {
  Object.assign(zlib, real)
  DatabaseSync.prototype.exec = exec
  syncBuiltinESMExports()
  await hub.close()
  removeTempDirs()
})

/** The most that uploading these at once, each from another person, adds to what is in use. */
async function peakOf(packs: ReadonlyArray<Uint8Array>, project = "ada/p"): Promise<number> {
  const watch = { idle: inUse(), peak: 0 }
  watching = watch
  const uploads = packs.map((pack, n) => {
    const caller = { actor: ["ada", "bob", "cal", "dee"][n]! }
    return hub.fs.reserve(caller, project, pack.byteLength, Effect.suspend(() => {
      // A body of its own, as a request has, held until the reply.
      const body = Uint8Array.from(pack)
      return Effect.tap(hub.fs.uploadPack(caller, project, body), () => Effect.sync(() => { look(); expect(body.byteLength).toBeGreaterThan(0) }))
    }))
  })
  await hub.run(Effect.all(uploads, { concurrency: "unbounded" }))
  watching = undefined
  return watch.peak
}

describe("unpacking holds no more than is reserved for it", () => {
  const most = 3 * deltaPackInflatedBytes
  it("when deltas carry much and build on a large file", async () => {
    const base = randomBytes(15 * MiB)
    await hub.run(hub.fs.uploadPack({ actor: "ada" }, "ada/p", writePack([{ kind: "blob", bytes: base }])))
    const packs = Array.from({ length: 4 }, () => deltaPack({ base, copied: Math.floor(1.9 * MiB), added: randomBytes(14 * MiB) }))
    const [one, four] = [await peakOf(packs.slice(0, 1)), await peakOf(packs.slice(1))]
    // Far above the body, so the watch saw the work and not only its ends.
    expect(one).toBeGreaterThan(40 * MiB)
    expect(one).toBeLessThan(packBytes + most)
    expect(four).toBeLessThan(bytesAtOnce + most)
  }, 60_000)
  it("when a small body unfolds into the most a pack may hold", async () => {
    const bases = [randomBytes(11.5 * MiB), randomBytes(11.5 * MiB)]
    for (const bytes of bases) await hub.run(hub.fs.uploadPack({ actor: "ada" }, "ada/p", writePack([{ kind: "blob", bytes }])))
    const packs = Array.from({ length: 4 }, () => deltaPack(...bases.map((base) => ({ base, copied: 9 * MiB, added: randomBytes(1.5 * MiB) }))))
    expect(await peakOf(packs)).toBeLessThan(4 * packs[0]!.byteLength + most)
  }, 60_000)
  it("when it is all folders, new or already there", async () => {
    const folders = () => writePack(Array.from({ length: 1_300 }, () => ({
      kind: "tree" as const,
      bytes: encodeTree(Array.from({ length: 484 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}`, mode: 0o100644, oid: randomBytes(20).toString("hex") })))
    })))
    const packs = [folders(), folders()]
    const added = await peakOf(packs)
    expect(added).toBeGreaterThan(40 * MiB)
    expect(added).toBeLessThan(bytesAtOnce + most)
    // Another project gains every one of them, and each row is written again.
    expect(await peakOf(packs, "ada/q")).toBeLessThan(bytesAtOnce + most)
  }, 60_000)
})
