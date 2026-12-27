/** Files too large for one upload: sent as pieces of their zlib stream, and checked against their Git ID before anything can name them. */
import { createHash, randomBytes } from "node:crypto"
import { deflateSync } from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS } from "../src/index.ts"
import { hashFile } from "../src/internal/gitFile.ts"
import { encodeCommit, encodeTree, hashObject } from "../src/internal/gitObject.ts"
import { writePack } from "../src/internal/gitPack.ts"
import { call, newProject, removeTempDirs, type Reply, Repo, startHub, storeLarge, tempDir, type TestHub, token } from "./support/fsHarness.ts"
import { deltaPack } from "./support/deltaPack.ts"
import { fileId, pieces } from "./support/largeFile.ts"

const LIMITS = { fileBytes: 400_000, partBytes: 50_000, fileParts: 12, objectBytes: 60_000, packBytes: 200_000, batchBytes: 250_000 }
let hub: TestHub
beforeAll(async () => {
  hub = await startHub({ dir: tempDir(), limits: LIMITS })
  await newProject(hub, "ada", "ada/p")
})
afterAll(async () => {
  await hub.close()
  removeTempDirs()
})
const at = "/projects/ada/p"
const outcome = (r: Reply) => [r.status, r.json.code]
const upload = async (stream: Uint8Array): Promise<Array<string>> => {
  const parts: Array<string> = []
  for (const piece of pieces(stream, LIMITS.partBytes)) parts.push((await call(hub, "ada", "POST", `${at}/parts`, piece)).json.part)
  return parts
}
const finish = (oid: string, size: number, parts: ReadonlyArray<string>, project = at) => call(hub, "ada", "POST", `${project}/files`, { oid, size, parts })

describe("a large file", () => {
  it("is refused whole, taken in parts, and read, cloned and fetched as any other", async () => {
    const content = randomBytes(300_000)
    const oid = fileId(content)
    expect((await call(hub, "ada", "POST", `${at}/packs`, writePack([{ kind: "blob", bytes: content.subarray(0, 60_001) }]))).json.code).toBe("object_too_large")
    const tree = encodeTree([{ name: "big", mode: 0o100755, oid }])
    const commit = encodeCommit({ tree: hashObject("tree", tree), parents: [], name: "a", email: "a@b", atSec: 1, message: "m" })
    const head = hashObject("commit", commit)
    await call(hub, "ada", "POST", `${at}/packs`, writePack([{ kind: "tree", bytes: tree }, { kind: "commit", bytes: commit }]))
    const push = () => call(hub, "ada", "POST", `${at}/branches/main/push`, { expectedHead: null, head })
    // Parts alone prove nothing: the push waits for the checked file.
    const parts = await upload(deflateSync(content))
    expect((await push()).json).toMatchObject({ code: "objects_missing", details: { missing: [oid] } })
    expect((await call(hub, "ada", "GET", `${at}/blobs/${oid}`)).status).toBe(404)
    expect((await finish(oid, content.length, parts)).json).toEqual({ oid, size: content.length })
    // A lost reply costs nothing but the question.
    expect((await finish(oid, content.length, parts)).status).toBe(200)
    expect((await push()).json).toMatchObject({ applied: true })

    const whole = await call(hub, "ada", "GET", `${at}/blobs/${oid}`)
    expect([whole.status, whole.headers.get("content-length"), whole.headers.get("x-sfs-sha256")]).toEqual([200, "300000", createHash("sha256").update(content).digest("hex")])
    expect(Buffer.from(whole.bytes).equals(content)).toBe(true)
    for (const [range, from, to] of [
      ["bytes=0-0", 0, 1],
      ["bytes=70000-200000", 70_000, 200_001],
      ["bytes=-10", 299_990, 300_000],
      ["bytes=-300000", 0, 300_000],
      ["bytes=-300001", 0, 300_000],
      ["bytes=299999-", 299_999, 300_000]
    ] as const) {
      const part = await call(hub, "ada", "GET", `${at}/blobs/${oid}`, undefined, { range })
      expect([part.status, part.headers.get("content-range")]).toEqual([206, `bytes ${from}-${to - 1}/300000`])
      expect(part.headers.get("content-length")).toBe(String(to - from))
      expect(Buffer.from(part.bytes).equals(content.subarray(from, to))).toBe(true)
    }
    expect((await call(hub, "ada", "GET", `${at}/blobs/${oid}`, undefined, { range: "bytes=300000-" })).status).toBe(416)
    expect((await call(hub, "ada", "POST", `${at}/blobs/batch`, { oids: [oid] })).json.code).toBe("batch_too_large")

    const clone = new Repo(tempDir())
    expect(await clone.net("clone", "-q", `${hub.url.replace("http://", `http://x:${token("ada")}@`)}/v1/git/ada/p.git`, ".")).toEqual({ status: 0, out: "" })
    expect(clone.gitBytes(["cat-file", "blob", oid]).equals(content)).toBe(true)
    expect(clone.try("fsck", "--full").status).toBe(0)
    expect(await hub.run(hub.fs.auditUsage("ada"))).toEqual(await hub.run(hub.fs.usage({ actor: "ada" }, "ada")))
  })
  it("is read in a batch and built on by deltas like any other when it is small", async () => {
    const content = randomBytes(5_000)
    const oid = fileId(content)
    // Empty deflate blocks: a stream far longer than the file, which must not be held whole.
    const stream = Buffer.concat([deflateSync(content, { level: 0 }).subarray(0, 2), Buffer.alloc(5 * 20_000, Buffer.from([0, 0, 0, 0xff, 0xff])), deflateSync(content, { level: 0 }).subarray(2)])
    expect((await finish(oid, content.length, await upload(stream))).json).toEqual({ oid, size: 5_000 })
    const batch = Buffer.from((await call(hub, "ada", "POST", `${at}/blobs/batch`, { oids: [oid, oid] })).bytes)
    expect([batch.readUInt32LE(4), batch.byteLength]).toEqual([2, 8 + 2 * (68 + 5_000)])
    for (const from of [8, 8 + 5_068]) expect(batch.subarray(from + 68, from + 5_068).equals(content)).toBe(true)
    const added = randomBytes(100)
    expect((await call(hub, "ada", "POST", `${at}/packs`, deltaPack({ base: content, copied: 5_000, added }))).status).toBe(200)
    const grown = Buffer.concat([content, added])
    expect(Buffer.from((await call(hub, "ada", "GET", `${at}/blobs/${fileId(grown)}`)).bytes).equals(grown)).toBe(true)
  })
  it("holds every limit at its bound", async () => {
    // Zeros compress to nothing, so the size declared is what is bounded, not the upload.
    for (const [size, want] of [[400_000, 200], [400_001, 413]] as const) {
      const content = Buffer.alloc(size, size % 251)
      expect((await finish(fileId(content), size, await upload(deflateSync(content)))).status).toBe(want)
    }
    expect((await call(hub, "ada", "POST", `${at}/parts`, new Uint8Array(50_000))).status).toBe(200)
    expect(outcome(await call(hub, "ada", "POST", `${at}/parts`, new Uint8Array(50_001)))).toEqual([413, "pack_too_large"])
    expect(outcome(await call(hub, "ada", "POST", `${at}/parts`, new Uint8Array(0)))).toEqual([400, "invalid_request"])
    const content = randomBytes(1_000)
    const stream = deflateSync(content)
    const cut = async (count: number) => {
      const step = Math.floor(stream.length / count)
      const parts: Array<string> = []
      for (let i = 0; i < count; i++) parts.push((await call(hub, "ada", "POST", `${at}/parts`, stream.subarray(i * step, i === count - 1 ? undefined : (i + 1) * step))).json.part)
      return parts
    }
    expect((await finish(fileId(content), 1_000, await cut(13))).status).toBe(400)
    expect((await finish(fileId(content), 1_000, await cut(12))).status).toBe(200)
  })
  it("refuses parts that are not that file, and leaves nothing to push", async () => {
    const content = randomBytes(90_000)
    const oid = fileId(content)
    const stream = deflateSync(content)
    const good = await upload(stream)
    const other = await upload(deflateSync(randomBytes(90_000)))
    const bomb = await upload(deflateSync(Buffer.alloc(40_000_000)))
    const trailing = await upload(Buffer.concat([stream, Buffer.from("more")]))
    const tries: Array<[string, () => Promise<Reply>, number, string]> = [
      ["other bytes", () => finish(oid, 90_000, other), 400, "invalid_object"],
      ["out of order", () => finish(oid, 90_000, [...good].reverse()), 400, "invalid_object"],
      ["one missing", () => finish(oid, 90_000, good.slice(0, 1)), 400, "invalid_object"],
      ["bytes after the end", () => finish(oid, 90_000, trailing), 400, "invalid_object"],
      ["a smaller size", () => finish(oid, 89_999, good), 400, "invalid_object"],
      ["a larger size", () => finish(oid, 90_001, good), 400, "invalid_object"],
      ["a bomb", () => finish(oid, 90_000, bomb), 400, "invalid_object"],
      ["a part twice", () => finish(oid, 90_000, [good[0]!, good[0]!]), 400, "invalid_request"],
      ["no parts", () => finish(oid, 90_000, []), 400, "invalid_request"],
      ["a path for a part", () => finish(oid, 90_000, ["../../etc/passwd"]), 400, "invalid_request"],
      ["a size that is not one", () => finish(oid, 1.5, good), 400, "invalid_request"],
      ["a part nobody sent", () => finish(oid, 90_000, ["a".repeat(64)]), 409, "parts_missing"]
    ]
    for (const [name, send, status, code] of tries) expect([name, ...outcome(await send())]).toEqual([name, status, code])
    expect((await call(hub, "ada", "GET", `${at}/blobs/${oid}`)).status).toBe(404)
    expect((await finish(oid, 90_000, good)).status).toBe(200)
    // A part belongs to one file.
    expect(outcome(await finish(fileId(randomBytes(9)), 90_000, good))).toEqual([409, "parts_missing"])
  })
  it("keeps parts to the project they were sent to", async () => {
    await newProject(hub, "ada", "ada/other")
    await newProject(hub, "eve", "eve/p")
    const content = randomBytes(1_000)
    const parts = await upload(deflateSync(content))
    expect(outcome(await finish(fileId(content), 1_000, parts, "/projects/ada/other"))).toEqual([409, "parts_missing"])
    expect(outcome(await call(hub, "eve", "POST", "/projects/eve/p/files", { oid: fileId(content), size: 1_000, parts }))).toEqual([409, "parts_missing"])
    await hub.grant("ada", "ada/p", "vera", "viewer")
    expect(outcome(await call(hub, "vera", "POST", `${at}/parts`, new Uint8Array(1)))).toEqual([403, "read_only"])
    expect(outcome(await call(hub, "vera", "POST", `${at}/files`, { oid: fileId(content), size: 1_000, parts }))).toEqual([403, "read_only"])
  })
  it("stores two uploads of one file at once a single time", async () => {
    const content = randomBytes(100_000)
    const oid = fileId(content)
    const sets = await Promise.all([upload(deflateSync(content)), upload(deflateSync(content, { level: 1 })), upload(deflateSync(content, { level: 0 }))])
    const before = await hub.run(hub.fs.usage({ actor: "ada" }, "ada"))
    const replies = await Promise.all(sets.map((parts) => finish(oid, content.length, parts)))
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200])
    const after = await hub.run(hub.fs.usage({ actor: "ada" }, "ada"))
    expect(after.uniqueBytes - before.uniqueBytes).toBe(100_000)
    expect(await hub.run(hub.fs.auditUsage("ada"))).toEqual(after)
  })
})

describe("a bomb", () => {
  it("is refused once it passes the size declared, without reading the rest", async () => {
    const stream = deflateSync(randomBytes(8 << 20))
    const all = [...pieces(stream, 64 << 10)]
    let read = 0
    const source = (async function* () {
      for (const piece of all) {
        read++
        yield piece
      }
    })()
    await expect(hashFile(source, stream.length, 1_024)).rejects.toThrow("larger than the 1024 bytes declared")
    expect(all.length).toBeGreaterThan(120)
    expect(read).toBeLessThan(20)
  })
})

describe("GitHub's limit", () => {
  it("is reached with the default limits: 100 MiB is taken and one byte more is not", async () => {
    const full = await startHub({ dir: tempDir() })
    await newProject(full, "ada", "ada/huge")
    const size = DEFAULT_FS_LIMITS.fileBytes
    expect(size).toBe(100 * 1024 * 1024)
    const sent = await storeLarge(full, "ada", "ada/huge", size, 7)
    expect(sent.reply.json).toEqual({ oid: sent.oid, size })
    const back = await call(full, "ada", "GET", `/projects/ada/huge/blobs/${sent.oid}`)
    expect([back.bytes.byteLength, fileId(back.bytes)]).toEqual([size, sent.oid])
    expect((await storeLarge(full, "ada", "ada/huge", size + 1, 8)).reply.json.code).toBe("object_too_large")
    await full.close()
  }, 120_000)
})
