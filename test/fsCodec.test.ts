import { createHash, randomBytes } from "node:crypto"
import { deflateSync } from "node:zlib"
import { DatabaseSync } from "node:sqlite"
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS, type DurableSqlStorage, makeDurableSqlExecutor, MetadataStore, MetadataStoreMemory, MetadataStoreSql, MetadataStoreSqlite, PackStore, PackStoreDisk, PackStoreMemory, PackStoreR2 } from "../src/index.ts"
import { CommitQueue, coalesce, mergeStep } from "../src/internal/fsModel.ts"
import { compareBytes, encodeTree, GitDataError, hashObject, isBranchName, parseCommit, parseTree } from "../src/internal/gitObject.ts"
import { applyDelta, entryHeader, externalBases, packHeader, type RawObject, resolveDeltas, scanPack, writePack } from "../src/internal/gitPack.ts"
import { packet, readUntilFlush, sideband } from "../src/internal/gitWire.ts"
import { removeTempDirs, Repo, tempDir } from "./support/fsHarness.ts"
import { rng } from "./support/random.ts"

afterAll(removeTempDirs)
const limits = { ...DEFAULT_FS_LIMITS, packObjects: 1_000, objectBytes: 1 << 24 }
const codeOf = (run: () => unknown): string => {
  try {
    run()
    return "ok"
  } catch (e) {
    return e instanceof GitDataError ? e.code : `UNEXPECTED ${String(e)}`
  }
}

describe("Git objects", () => {
  it("orders names as UTF-8 bytes, including above U+FFFF", () => {
    const names = ["a", "a.b", "a/", "ab", "\uffee", "\u{1f600}", "\ue000", "é", "Z", "\u{10ffff}", "\ud7ff"]
    for (const a of names) for (const b of names) expect(Math.sign(compareBytes(a, b))).toBe(Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b))))
  })
  it("round-trips trees and refuses malformed ones", () => {
    const oid = "ab".repeat(20)
    const items = ["b", "a", "a.x"].map((name) => ({ name, mode: 0o100644, oid }))
    const bytes = encodeTree([...items, { name: "a-dir", mode: 0o040000, oid }])
    expect(encodeTree(parseTree(bytes))).toEqual(bytes)
    const entry = (mode: string, name: string | Buffer) => Buffer.concat([Buffer.from(`${mode} `), Buffer.from(name), Buffer.from([0]), Buffer.from(oid, "hex")])
    expect(codeOf(() => parseTree(entry("100644", Buffer.from([0xff, 0xfe]))))).toBe("unsupported_path")
    expect(codeOf(() => parseTree(entry("100644", "..")))).toBe("unsupported_path")
    expect(codeOf(() => parseTree(entry("100644", ".Git")))).toBe("unsupported_path")
    for (const bad of [entry("100644", ""), entry("100644", "a/b"), entry("170000", "x"), entry("9", "x"), entry("", "x"), entry("100644", "x").subarray(0, 20), Buffer.concat([entry("100644", "b"), entry("100644", "a")]), Buffer.concat([entry("100644", "a"), entry("100644", "a")]), Buffer.concat([entry("100644", "a"), entry("40000", "a")])]) {
      expect(codeOf(() => parseTree(bad))).toBe("invalid_object")
    }
  })
  it("agrees with git check-ref-format on branch names", () => {
    const repo = new Repo()
    const names = ["main", "feat/x", "a..b", "a b", "-x", "x-", "a@{b", "a@b", "x.lock", "x.lock/y", "x/.y", ".x", "x.", "a//b", "/a", "a/", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a]b", "a\\b", "é", "\u{1f600}", "a\u007fb", "a\u0001b", "x.lockx"]
    for (const name of names) expect([name, isBranchName(name)]).toEqual([name, repo.try("check-ref-format", "--branch", name).status === 0])
    // Git reads a lone @ as HEAD, so it names no branch of its own.
    expect(isBranchName("@")).toBe(false)
    expect([isBranchName("x".repeat(255)), isBranchName("x".repeat(256)), isBranchName("\ud800"), isBranchName("HEAD")]).toEqual([true, false, false, false])
  })
  it("reads commits with missing bodies and legacy encodings, and refuses headless ones", () => {
    const tree = `tree ${"a".repeat(40)}\n`
    expect(parseCommit(Buffer.from(`${tree}author a <b> 1 +0000\ncommitter c <d> 2 +0000\n`)).message).toBe("")
    expect(parseCommit(Buffer.from(`${tree}author \xe9 <b> 1 +0000\ncommitter c <d> 2 +0000\nencoding ISO-8859-1\n\n\xe9`, "latin1"))).toMatchObject({ message: "é", author: { name: "é" } })
    expect(parseCommit(Buffer.from(`${tree}author a <b> 1 +0000\ncommitter c <d> 2 +0000\nencoding made-up\n\nok`)).message).toBe("ok")
    for (const bad of ["", tree, `${tree}committer c <d> 2 +0000\n`, `${tree}author a <b> 1 +0000\n`]) expect(codeOf(() => parseCommit(Buffer.from(bad)))).toBe("invalid_object")
  })
})

describe("Git packs", () => {
  it("resolves Git's own delta packs to the same objects", () => {
    const repo = new Repo()
    const base = Array.from({ length: 400 }, (_, i) => `line ${i} ${i * 7919}`)
    const first = repo.commit({ big: base.join("\n") })
    for (let i = 0; i < 6; i++) {
      base[i * 40] = `edit ${i}`
      base.splice(i * 30, 0, "inserted")
      repo.commit({ big: base.join("\n"), [`f${i}`]: String(i) })
    }
    const head = repo.git("rev-parse", "HEAD")
    const want = repo.git("rev-list", "--objects", head).split("\n").map((l) => l.slice(0, 40)).sort()
    for (const flags of [["--delta-base-offset"], ["--no-reuse-delta"], ["--window=0"]]) {
      const scan = scanPack(repo.pack(head, [], ...flags), limits)
      expect(scan.deltas.length > 0).toBe(flags[0] !== "--window=0")
      const all = resolveDeltas(scan, new Map(), limits)
      expect(all.map((o) => hashObject(o.kind, o.bytes)).sort()).toEqual(want)
    }
    const thin = scanPack(repo.pack(head, [first]), limits)
    const needs = externalBases(thin)
    expect(needs.length).toBeGreaterThan(0)
    expect(codeOf(() => resolveDeltas(thin, new Map(), limits))).toBe("invalid_pack")
    const external = new Map(needs.map((oid) => [oid, { kind: repo.git("cat-file", "-t", oid), bytes: repo.gitBytes(["cat-file", repo.git("cat-file", "-t", oid), oid]) } as RawObject]))
    const got = resolveDeltas(thin, external, limits).map((o) => hashObject(o.kind, o.bytes)).sort()
    expect(got).toEqual(repo.git("rev-list", "--objects", head, `^${first}`).split("\n").map((l) => l.slice(0, 40)).sort())
  })
  it("writes packs Git accepts, with exact ranges", () => {
    const objects: Array<RawObject> = [0, 1, 15, 16, 2047, 2048, 300_000].map((n) => ({ kind: "blob", bytes: randomBytes(n) }))
    const pack = writePack(objects)
    const repo = new Repo()
    repo.gitBytes(["index-pack", "--stdin", "--strict"], pack)
    const scan = scanPack(pack, limits)
    expect(scan.objects.map((o) => [o.oid, o.size])).toEqual(objects.map((o) => [hashObject("blob", o.bytes), o.bytes.byteLength]))
    for (const [i, o] of scan.objects.entries()) expect(repo.gitBytes(["cat-file", "blob", o.oid])).toEqual(objects[i]!.bytes)
  })
  it("holds every limit exactly at its bound", () => {
    const blob = (n: number): RawObject => ({ kind: "blob", bytes: new Uint8Array(n) })
    expect(codeOf(() => scanPack(writePack([blob(64)]), { ...limits, objectBytes: 64 }))).toBe("ok")
    expect(codeOf(() => scanPack(writePack([blob(65)]), { ...limits, objectBytes: 64 }))).toBe("object_too_large")
    expect(codeOf(() => scanPack(writePack([blob(1), blob(2)]), { ...limits, packObjects: 2 }))).toBe("ok")
    expect(codeOf(() => scanPack(writePack([blob(1), blob(2)]), { ...limits, packObjects: 1 }))).toBe("pack_too_large")
  })
  /** A small pack that would inflate to `count` objects of `size` zeros. */
  const bomb = (kind: "tree" | "blob" | "commit", count: number, size: number): Buffer => {
    const stream = deflateSync(Buffer.alloc(size), { level: 9 })
    const body = Buffer.concat([packHeader(count), ...Array.from({ length: count }, () => [entryHeader(kind, size), stream]).flat()])
    return Buffer.concat([body, createHash("sha1").update(body).digest()])
  }
  it("refuses trees, commits or files that inflate past their share, before inflating the one that does", () => {
    const limits = { ...DEFAULT_FS_LIMITS, treeBytes: 100_000, commitBytes: 100_000, objectBytes: 100_000, deltaPackInflatedBytes: 300_000, packInflatedBytes: 500_000 }
    // Zeros are no tree, so a pack within bounds is refused only later, by the parser.
    expect(scanPack(bomb("tree", 3, 100_000), limits).objects).toHaveLength(3)
    expect(codeOf(() => scanPack(bomb("tree", 4, 100_000), limits))).toBe("pack_too_large")
    expect(codeOf(() => scanPack(bomb("commit", 4, 100_000), limits))).toBe("pack_too_large")
    expect(scanPack(bomb("blob", 5, 100_000), limits).objects).toHaveLength(5)
    expect(codeOf(() => scanPack(bomb("blob", 6, 100_000), limits))).toBe("pack_too_large")
    for (const kind of ["tree", "blob", "commit"] as const) expect(codeOf(() => scanPack(bomb(kind, 1, 100_001), limits))).toBe("object_too_large")
  })
  it("holds no more than the documented 48 MiB of trees, and stops a file bomb within seconds", () => {
    const { deltaPackInflatedBytes, objectBytes, packBytes, packInflatedBytes, treeBytes } = DEFAULT_FS_LIMITS
    expect(codeOf(() => scanPack(bomb("tree", 24, treeBytes), DEFAULT_FS_LIMITS))).toBe("pack_too_large")
    const most = scanPack(bomb("tree", 6, 8 << 20), DEFAULT_FS_LIMITS)
    expect(most.objects.reduce((sum, o) => sum + (o.bytes?.byteLength ?? 0), 0)).toBe(deltaPackInflatedBytes)
    const pack = bomb("blob", Math.floor(packBytes / 33_000), objectBytes)
    expect(pack.byteLength).toBeGreaterThan(packBytes / 2)
    const start = performance.now()
    expect(codeOf(() => scanPack(pack, DEFAULT_FS_LIMITS))).toBe("pack_too_large")
    expect(packInflatedBytes).toBe(256 << 20)
    expect(performance.now() - start).toBeLessThan(5_000)
  })
  it("resolves a long delta chain in time that grows with its length, not its square", () => {
    const repo = new Repo()
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${i * 7919}`)
    const ids: Array<string> = []
    for (let i = 0; i < 400; i++) {
      lines[i % 60] = `edit ${i}`
      ids.push(repo.gitBytes(["hash-object", "-w", "--stdin"], lines.join("\n")).toString().trim())
    }
    const pack = repo.gitBytes(["pack-objects", "--stdout", "-q", "--window=250", "--depth=4000"], `${ids.join("\n")}\n`)
    const scan = scanPack(pack, DEFAULT_FS_LIMITS)
    expect(scan.deltas.length).toBeGreaterThan(300)
    expect(resolveDeltas(scan, new Map(), DEFAULT_FS_LIMITS)).toHaveLength(400)
  })
  it("refuses an object that inflates past its declared size", () => {
    const bomb = deflateSync(new Uint8Array(50_000_000))
    const body = Buffer.concat([packHeader(1), entryHeader("blob", 10), bomb])
    expect(codeOf(() => scanPack(Buffer.concat([body, createHash("sha1").update(body).digest()]), limits))).toBe("invalid_pack")
  })
  it("never fails except with a typed error on mutated packs and deltas", () => {
    const random = rng(7)
    const repo = new Repo()
    const head = repo.commit({ a: "x".repeat(500), b: "y" })
    const good = repo.pack(head)
    for (let i = 0; i < 4_000; i++) {
      const bad = Buffer.from(good.subarray(0, random.int(3) === 0 ? random.int(good.length) + 1 : good.length))
      for (let k = 0; k <= random.int(3); k++) bad[random.int(bad.length)] = random.int(256)
      // Half keep a valid checksum, so damage reaches the entry parser.
      if (random.int(2) === 0 && bad.length > 32) createHash("sha1").update(bad.subarray(0, -20)).digest().copy(bad, bad.length - 20)
      const code = codeOf(() => resolveDeltas(scanPack(bad, limits), new Map(), limits))
      expect(code).not.toContain("UNEXPECTED")
      const delta = codeOf(() => applyDelta(randomBytes(random.int(40)), randomBytes(random.int(40)), 1 << 16))
      expect(delta).not.toContain("UNEXPECTED")
    }
  })
})

describe("pkt-lines", () => {
  it("round-trips lines and splits side-band data", () => {
    const { lines, rest } = readUntilFlush(Buffer.concat([packet("a\n"), packet("b"), Buffer.from("0000PACK")]))
    expect([lines, Buffer.from(rest).toString()]).toEqual([["a", "b"], "PACK"])
    for (const bad of ["zzzz", "0003", "00ffab", "00"]) expect(() => readUntilFlush(Buffer.from(bad))).toThrow()
    const data = randomBytes(200_000)
    const wire = sideband(data)
    const out: Array<Buffer> = []
    for (let at = 0; at < wire.length; ) {
      const n = Number.parseInt(Buffer.from(wire.subarray(at, at + 4)).toString(), 16)
      expect(n).toBeLessThanOrEqual(65_520)
      expect(wire[at + 4]).toBe(1)
      out.push(Buffer.from(wire.subarray(at + 5, at + n)))
      at += n
    }
    expect(Buffer.concat(out)).toEqual(data)
  })
})

describe("merge decisions", () => {
  it("takes the changed side, and conflicts only when both changed differently", () => {
    const item = (oid: string, mode = 0o100644) => ({ name: "n", mode, oid: oid.repeat(40) })
    const sides = [undefined, item("1"), item("2"), item("1", 0o100755), item("3", 0o120000)]
    const eq = (a: (typeof sides)[number], b: (typeof sides)[number]) => a?.oid === b?.oid && a?.mode === b?.mode
    for (const base of sides) for (const ours of sides) for (const theirs of sides) {
      const step = mergeStep(base, ours, theirs)
      const changed = [ours, theirs].filter((side) => !eq(side, base))
      if (changed.length === 2 && !eq(ours, theirs)) expect("conflict" in step).toBe(true)
      else expect(step).toEqual({ item: changed.length === 0 ? base : changed[0] })
    }
    expect(mergeStep(item("1"), undefined, item("2"))).toEqual({ conflict: "deleted_by_us" })
    expect(mergeStep(item("1"), item("2"), undefined)).toEqual({ conflict: "deleted_by_them" })
    expect(mergeStep(undefined, item("1"), item("2"))).toEqual({ conflict: "both_added" })
    expect(mergeStep(item("1"), item("2"), item("3", 0o120000))).toEqual({ conflict: "type_changed" })
  })
  it("coalesces ranges without losing or reordering any", () => {
    const random = rng(3)
    for (let i = 0; i < 200; i++) {
      let offset = 0
      const items = Array.from({ length: 50 }, (_, n) => {
        offset += random.int(200)
        const length = random.int(100) + 1
        const range = { pack: n < 25 ? "p" : "q", offset, length }
        offset += length
        return range
      })
      const joined = coalesce(items, 50, 1_000)
      expect(joined.flatMap((r) => r.items)).toEqual(items)
      for (const r of joined) for (const it of r.items) expect(it.pack === r.pack && it.offset >= r.offset && it.offset + it.length <= r.offset + r.length).toBe(true)
    }
  })
  it("pops the newest generation first", () => {
    const queue = new CommitQueue()
    for (const n of [3, 1, 9, 9, 2]) queue.push(`c${n}`, n)
    expect([1, 2, 3, 4, 5].map(() => queue.pop()?.slice(1))).toEqual(["9", "9", "3", "2", "1"])
  })
})

/** The Durable Object SQL surface over Node's SQLite: same engine, not the same host. */
function nodeDurableStorage(): DurableSqlStorage {
  const db = new DatabaseSync(":memory:")
  return {
    sql: {
      exec: (query, ...bindings) => {
        const rows = db.prepare(query).all(...(bindings as Array<string | number>)) as Array<Record<string, unknown>>
        return { toArray: () => rows }
      }
    },
    transactionSync: (body) => {
      db.exec("SAVEPOINT t")
      try {
        const value = body()
        db.exec("RELEASE t")
        return value
      } catch (e) {
        db.exec("ROLLBACK TO t")
        throw e
      }
    }
  }
}

describe.each([
  ["memory", () => MetadataStoreMemory],
  ["sqlite", () => MetadataStoreSqlite(nodePath.join(tempDir(), "m.db"))],
  ["durable object SQL", () => MetadataStoreSql(makeDurableSqlExecutor(nodeDurableStorage()))]
])("MetadataStore: %s", (_, layer) => {
  it("behaves like a model under random operations", async () => {
    const random = rng(11)
    const model = new Map<string, string>()
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* MetadataStore
        const key = () => `${["a", "a/", "a/b", "b", "%", "_"][random.int(6)]}${random.int(4)}`
        for (let i = 0; i < 1_500; i++) {
          const op = random.int(5)
          if (op <= 1) {
            const checks = Array.from({ length: random.int(3) }, () => key()).map((k) => ({ namespace: "n", key: k, expectedJson: random.int(4) === 0 ? "wrong" : model.get(k) }))
            const writes = [...new Set(Array.from({ length: random.int(4) }, key))].map((k) => ({ namespace: "n", key: k, valueJson: String(i) }))
            const deletes = [key()].filter((k) => !writes.some((w) => w.key === k)).map((k) => ({ namespace: "n", key: k }))
            const applied = yield* store.atomic({ checks, writes, deletes })
            expect(applied).toBe(checks.every((c) => c.expectedJson === model.get(c.key)))
            if (applied) {
              for (const w of writes) model.set(w.key, w.valueJson)
              for (const d of deletes) model.delete(d.key)
            }
          } else if (op === 2) {
            const keys = Array.from({ length: 5 }, key)
            expect(yield* store.getMany("n", keys)).toEqual(keys.map((k) => model.get(k)))
          } else {
            const prefix = ["", "a", "a/", "%", "zz"][random.int(5)]!
            const after = random.int(2) === 0 ? undefined : key()
            const limit = random.int(6) + 1
            const want = [...model].filter(([k]) => k.startsWith(prefix) && (after === undefined || k > after)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit)
            expect((yield* store.scan("n", { prefix, after, limit })).map((r) => [r.key, r.valueJson])).toEqual(want)
          }
        }
        expect(yield* store.scan("other", { prefix: "", limit: 10 })).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(layer()))
    )
  })
})

const bucket = () => {
  const objects = new Map<string, Uint8Array>()
  return {
    get: async (key: string, { range }: { range: { offset: number; length: number } }) => {
      const b = objects.get(key)?.slice(range.offset, range.offset + range.length)
      return b === undefined ? null : { arrayBuffer: async () => b.buffer as ArrayBuffer }
    },
    put: async (key: string, value: Uint8Array) => objects.set(key, Uint8Array.from(value)),
    delete: async (key: string) => objects.delete(key)
  }
}

describe.each([
  ["memory", (): Layer.Layer<PackStore> => PackStoreMemory],
  ["disk", () => PackStoreDisk(tempDir())],
  ["r2", () => PackStoreR2(bucket())]
])("PackStore: %s", (_, layer) => {
  it("reads ranges, keeps accounts apart, and fails on short or missing data", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* PackStore
        const bytes = randomBytes(1_000)
        const id = "0f".repeat(32)
        yield* store.put("a", id, bytes)
        expect(Buffer.from(yield* store.read("a", id, 10, 20))).toEqual(bytes.subarray(10, 30))
        for (const [account, offset, length] of [["b", 0, 1], ["a", 990, 20]] as const) {
          expect((yield* Effect.flip(store.read(account, id, offset, length)))._tag).toBe("HubStorageError")
        }
        yield* store.put("b", id, bytes)
        yield* store.remove("a", id)
        yield* store.remove("a", id)
        yield* Effect.flip(store.read("a", id, 0, 1))
        expect((yield* store.read("b", id, 0, 1)).byteLength).toBe(1)
      }).pipe(Effect.provide(layer()))
    )
  })
})
