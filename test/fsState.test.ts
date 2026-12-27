import { histories, history } from "./support/branchHistory.ts"
import { randomBytes } from "node:crypto"
import { deflateSync } from "node:zlib"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { afterAll, describe, expect, it } from "vitest"
import { type FsBranch, FsError, type FsLimits } from "../src/index.ts"
import { checkStores, Client, type Files, openFs, recoverable, Stores, strays, submodule } from "./support/fsWorld.ts"
import { deltaPack } from "./support/deltaPack.ts"
import { type Random, rng } from "./support/random.ts"
import type { ObjectRow } from "../src/internal/fsModel.ts"
import { encodeTree, hashObject } from "../src/internal/gitObject.ts"
import { writePack } from "../src/internal/gitPack.ts"
import { removeTempDirs, Repo } from "./support/fsHarness.ts"

afterAll(removeTempDirs)

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ada = { actor: "ada" }

const START = 1_800_000_000_000
/** A clock the test moves by hand. */
class Time {
  now = START
  readonly clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => this.now,
    currentTimeMillis: Effect.sync(() => this.now),
    currentTimeNanosUnsafe: () => BigInt(this.now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(this.now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(this.now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(this.now) * 1_000_000n),
    sleep: () => Effect.void
  } as unknown as Clock.Clock
  run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provideService(effect, Clock.Clock, this.clock))
}

async function world(limits: Partial<FsLimits> = {}) {
  const stores = new Stores()
  const time = new Time()
  /** Runs once, just before collection next lists rows of this kind. */
  const before: { ns?: string; run?: Effect.Effect<unknown, unknown> | undefined } = {}
  stores.scanning = (ns) => {
    if (ns !== before.ns || before.run === undefined) return Effect.void
    const { run } = before
    before.run = undefined
    return Effect.asVoid(Effect.orDie(run))
  }
  const fs = await openFs(stores, limits)
  const git = new Client()
  await time.run(fs.createProject(ada, { project: "ada/p", requestId: "p" }))
  const save = (project: string, branch: string, expectedHead: string | null, head: string, extra: { force?: boolean } = {}) =>
    Effect.andThen(fs.uploadPack(ada, project, git.pack(head, expectedHead === null ? [] : [expectedHead])), fs.push(ada, project, branch, { expectedHead, head, ...extra }))
  return { stores, time, fs, git, save, before }
}
type World = Awaited<ReturnType<typeof world>>

const tag = (effect: Effect.Effect<unknown, unknown>) => Effect.map(Effect.flip(effect), (e) => (e instanceof FsError ? e.code : String((e as { _tag: string })._tag)))

describe("crash at every write", () => {
  const base: Files = { a: "1", "d/b": "2", "d/c": "3" }
  /** Each scenario prepares a state, then names one request to crash and repeat. */
  const scenarios: Record<string, (w: World) => Promise<() => Effect.Effect<unknown, unknown>>> = {
    createProject: async (w) => () => w.fs.createProject(ada, { project: "ada/q", requestId: "q" }),
    upload: async (w) => {
      const pack = w.git.pack(w.git.commit(base, []))
      return () => w.fs.uploadPack(ada, "ada/p", pack)
    },
    "first push": async (w) => {
      const head = w.git.commit(base, [])
      await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
      return () => w.fs.push(ada, "ada/p", "main", { expectedHead: null, head })
    },
    "three offline commits": async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      const chain = [1, 2, 3].reduce((parent, n) => w.git.commit({ ...base, n: String(n) }, [parent]), first)
      return () => w.save("ada/p", "main", first, chain)
    },
    "forced push": async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      const other = w.git.commit({ z: "z" }, [])
      return () => w.save("ada/p", "main", first, other, { force: true })
    },
    createBranch: async (w) => {
      await w.time.run(w.save("ada/p", "main", null, w.git.commit(base, [])))
      return () => w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" })
    },
    "merging update": async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
      const mine = w.git.commit({ ...base, "d/b": "mine" }, [first])
      await w.time.run(w.save("ada/p", "b", first, mine))
      await w.time.run(w.save("ada/p", "main", first, w.git.commit({ ...base, a: "theirs" }, [first])))
      return () => w.fs.update(ada, "ada/p", "b", { expectedHead: mine })
    },
    delete: async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
      return () => w.fs.deleteBranch(ada, "ada/p", "b", first)
    },
    restore: async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
      const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", first))
      return () => w.fs.restoreBranch(ada, "ada/p", id)
    },
    purge: async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
      const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", first))
      return () => w.fs.purgeTrash(ada, "ada/p", id)
    },
    "purge of unsaved history": async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      const mine = w.git.commit({ ...base, "d/e/f": "deep" }, [w.git.commit({ ...base, "d/x": "gone" }, [first])])
      await w.time.run(w.save("ada/p", "b", null, mine))
      const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", mine))
      return () => w.fs.purgeTrash(ada, "ada/p", id)
    },
    "large file": async (w) => {
      const content = randomBytes(3_000).toString("hex")
      const oid = w.git.put({ kind: "blob", bytes: Buffer.from(content) })
      const stream = deflateSync(content)
      const parts: Array<string> = []
      for (const piece of [stream.subarray(0, 1_000), stream.subarray(1_000)]) parts.push((await w.time.run(w.fs.uploadPart(ada, "ada/p", piece))).part)
      return () => w.fs.storeFile(ada, "ada/p", { oid, size: content.length, parts })
    },
    setMember: async (w) => () => w.fs.setMember(ada, "ada/p", "bob", "viewer"),
    removeMember: async (w) => {
      await w.time.run(w.fs.setMember(ada, "ada/p", "bob", "viewer"))
      return () => w.fs.removeMember(ada, "ada/p", "bob")
    },
    transferAccount: async (w) => () => w.fs.transferAccount("ada", "ada", "bob"),
    createAccount: async (w) => () => w.fs.createAccount("acme", "ada"),
    collect: async (w) => {
      const first = w.git.commit(base, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      await w.time.run(w.save("ada/p", "main", first, w.git.commit({ only: "this" }, []), { force: true }))
      await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(w.git.commit({ stray: "s" }, []))))
      w.time.now += 40 * DAY
      return () => w.fs.collect("ada/p")
    }
  }
  /** What a person can observe, without times and generated names. */
  const view = (w: World) => ({
    branches: w.stores.parsed<Record<string, unknown>>("fs_branch").map(([k, b]) => [k, b["head"], b["tree"], b["baseCommit"]]),
    trash: w.stores.parsed<{ branch: { head: string }; reason: string }>("fs_trash").map(([, t]) => [t.branch.head, t.reason]),
    projects: w.stores.rows("repo").map(([k]) => k),
    objects: w.stores.rows("fs_object").map(([k]) => k),
    // Names are random, and a crash may leave a pending pack for collection to find.
    packs: w.stores.parsed<{ state: string; live: number }>("fs_pack").filter(([, p]) => p.state !== "pending").map(([, p]) => p.live).sort(),
    usage: w.stores.rows("fs_usage"),
    // An account's time of creation is not worth a field; its owner is.
    accounts: w.stores.parsed<{ owner: string }>("fs_account").map(([k, a]) => [k, a.owner]),
    access: [w.stores.rows("acl"), w.stores.rows("fs_member"), w.stores.rows("fs_owner"), w.stores.rows("fs_project")]
  })
  it.each(Object.keys(scenarios))("%s", async (name) => {
    const w = await world()
    const request = await scenarios[name]!(w)
    const start = w.stores.snapshot()
    w.stores.writes = 0
    await w.time.run(request())
    const writes = w.stores.writes
    const want = view(w)
    expect(checkStores(w.stores)).toEqual([])
    expect(writes).toBeGreaterThan(0)
    for (let n = 1; n <= writes; n++) {
      for (const when of ["before", "after"] as const) {
        w.stores.restore(start)
        w.stores.fuse = { n, when }
        expect(await w.time.run(tag(request()))).toBe("HubStorageError")
        expect([n, when, checkStores(w.stores)]).toEqual([n, when, []])
        w.stores.fuse = undefined
        await w.time.run(request())
        expect([n, when, checkStores(w.stores)]).toEqual([n, when, []])
        expect([n, when, view(w)]).toEqual([n, when, want])
      }
    }
  })
})

describe("collection", () => {
  it("removes exactly what nothing saved reaches, after its grace period", async () => {
    const w = await world()
    await w.time.run(w.fs.createProject(ada, { project: "ada/q", requestId: "q" }))
    const first = w.git.commit({ shared: "s", a: "1" }, [])
    await w.time.run(w.save("ada/p", "main", null, first))
    await w.time.run(w.save("ada/q", "main", null, w.git.commit({ shared: "s", lonely: "l" }, [])))
    await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
    const mine = w.git.commit({ shared: "s", lonely: "l", b: "b" }, [first])
    await w.time.run(w.save("ada/p", "b", first, mine))
    const full = await w.time.run(w.fs.usage(ada, "ada"))
    await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", mine))
    w.time.now += 29 * DAY
    expect(await w.time.run(w.fs.collect("ada/p"))).toEqual({ objects: 0, bytes: 0, packs: 0, trash: 0 })
    expect(await w.time.run(w.fs.usage(ada, "ada"))).toEqual(full)
    w.time.now += 1 * DAY
    const swept = await w.time.run(w.fs.collect("ada/p"))
    expect(swept).toMatchObject({ trash: 1, objects: 3 })
    expect(checkStores(w.stores)).toEqual([])
    // "l" is still held by ada/q, so only "b" stops being charged.
    const left = await w.time.run(w.fs.usage(ada, "ada"))
    expect([left.files, left.uniqueBytes - left.metadataBytes]).toEqual([full.files - 1, full.uniqueBytes - full.metadataBytes - 1])
    expect(await w.time.run(tag(w.fs.getCommit(ada, "ada/p", mine)))).toBe("object_not_found")
    const lonely = w.git.put({ kind: "blob", bytes: Buffer.from("l") })
    expect(await w.time.run(tag(w.fs.readBlob(ada, "ada/p", lonely)))).toBe("object_not_found")
    expect(Buffer.from((await w.time.run(w.fs.readBlob(ada, "ada/q", lonely))).bytes).toString()).toBe("l")
  })
  it("keeps an upload that is waiting for its push, and makes a late push upload again", async () => {
    const w = await world()
    const head = w.git.commit({ a: "1" }, [])
    await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
    w.time.now += 23 * HOUR
    expect((await w.time.run(w.fs.collect("ada/p"))).objects).toBe(0)
    // Uploading again restarts the clock.
    await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
    w.time.now += 23 * HOUR
    expect((await w.time.run(w.fs.collect("ada/p"))).objects).toBe(0)
    w.time.now += 2 * HOUR
    expect((await w.time.run(w.fs.collect("ada/p"))).objects).toBe(3)
    expect(w.stores.packs.size).toBe(0)
    expect(await w.time.run(tag(w.fs.push(ada, "ada/p", "main", { expectedHead: null, head })))).toBe("objects_missing")
    await w.time.run(w.save("ada/p", "main", null, head))
    expect(checkStores(w.stores)).toEqual([])
  })
  it.each(["fs_branch", "fs_trash", "fs_commit", "fs_object"])("leaves no saved commit without its objects when a push, delete and purge run before it lists %s", async (ns) => {
    const w = await world()
    await w.time.run(w.save("ada/p", "main", null, w.git.commit({ a: "1" }, [])))
    const late = w.git.commit({ late: "work" }, [w.git.commit({ late: "wor" }, [])])
    await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(late)))
    w.time.now += 2 * DAY
    w.before.ns = ns
    w.before.run = Effect.gen(function* () {
      yield* w.fs.push(ada, "ada/p", "tmp", { expectedHead: null, head: late })
      const entry = yield* w.fs.deleteBranch(ada, "ada/p", "tmp", late)
      yield* w.fs.purgeTrash(ada, "ada/p", entry.id)
    })
    await w.time.run(w.fs.collect("ada/p"))
    expect(w.before.run).toBeUndefined()
    expect(checkStores(w.stores)).toEqual([])
    expect(await w.time.run(tag(w.fs.createBranch(ada, "ada/p", "again", { requestId: "r", from: { commit: late } })))).toBe("objects_missing")
    expect(await w.time.run(tag(w.fs.push(ada, "ada/p", "tmp", { expectedHead: null, head: late })))).toBe("objects_missing")
  })
  it("cannot strand saved work while branches are pushed, deleted and purged around it", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = rng(seed)
      const w = await world()
      const first = w.git.commit({ a: "1", "d/x": "2" }, [])
      const second = w.git.commit({ a: "2", "d/x": "2" }, [first])
      await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(second)))
      w.time.now += 2 * DAY
      w.stores.pause = () => (random.int(3) === 0 ? Effect.yieldNow : Effect.void)
      const come = (name: string, head: string) =>
        Effect.gen(function* () {
          yield* w.fs.push(ada, "ada/p", name, { expectedHead: null, head })
          const entry = yield* w.fs.deleteBranch(ada, "ada/p", name, head)
          yield* w.fs.purgeTrash(ada, "ada/p", entry.id)
        }).pipe(Effect.ignore)
      await w.time.run(Effect.all([come("x", second), come("y", first), w.fs.collect("ada/p"), w.fs.collect("ada/p")], { concurrency: "unbounded" }))
      expect([seed, checkStores(w.stores)]).toEqual([seed, []])
    }
  })
  it("removes a history of more commits than one transaction takes, and no commit row outlives its objects", async () => {
    const w = await world()
    const main = w.git.commit({ a: "1" }, [])
    await w.time.run(w.save("ada/p", "main", null, main))
    const chain: Array<string> = []
    for (let i = 0; i < 5_100; i++) chain.push(w.git.commit({ gone: "x" }, chain.slice(-1)))
    const [middle, last] = [chain[4_999]!, chain[5_099]!]
    await w.time.run(w.save("ada/p", "b", null, middle))
    // `Client.pack` would walk the whole history again.
    await w.time.run(w.fs.uploadPack(ada, "ada/p", writePack(chain.slice(5_000).map((oid) => w.git.objects.get(oid)!))))
    await w.time.run(w.fs.push(ada, "ada/p", "b", { expectedHead: middle, head: last }))
    const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", last))
    expect(w.stores.rows("fs_commit")).toHaveLength(5_101)
    // Seen where it matters: just before each transaction that removes objects.
    let swept = 0
    w.stores.committing = (tx) => {
      if (!(tx.deletes ?? []).some((d) => d.namespace === "fs_object")) return
      swept++
      expect(w.stores.rows("fs_commit").map(([key]) => key)).toEqual([`ada/p:${main}`])
    }
    await w.time.run(w.fs.purgeTrash(ada, "ada/p", id))
    expect(swept).toBeGreaterThan(1)
    expect(checkStores(w.stores)).toEqual([])
  }, 60_000)
  it("removes objects a purge gave up even when they are new, and nothing another project or branch holds", async () => {
    const w = await world()
    await w.time.run(w.fs.createProject(ada, { project: "ada/q", requestId: "q" }))
    const first = w.git.commit({ shared: "s", a: "1" }, [])
    await w.time.run(w.save("ada/p", "main", null, first))
    const mine = w.git.commit({ shared: "s", a: "1", "d/secret": "x" }, [first])
    await w.time.run(w.save("ada/p", "b", null, mine))
    await w.time.run(w.save("ada/q", "main", null, w.git.commit({ secret: "x" }, [])))
    const secret = w.git.put({ kind: "blob", bytes: Buffer.from("x") })
    const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", mine))
    await w.time.run(w.fs.purgeTrash(ada, "ada/p", id))
    expect(checkStores(w.stores)).toEqual([])
    expect(await w.time.run(tag(w.fs.readBlob(ada, "ada/p", secret)))).toBe("object_not_found")
    expect(Buffer.from((await w.time.run(w.fs.readBlob(ada, "ada/q", secret))).bytes).toString()).toBe("x")
    expect((await w.time.run(w.fs.getBranch(ada, "ada/p", "main"))).head).toBe(first)
    expect((await w.time.run(w.fs.readTree(ada, "ada/p", first, { depth: "all" }))).byteLength).toBeGreaterThan(16)
  })
  it("stops serving a purged commit that another branch started from and has since left", async () => {
    const w = await world()
    const clean = w.git.commit({ a: "1" }, [])
    await w.time.run(w.save("ada/p", "main", null, clean))
    const leaked = w.git.commit({ a: "1", "d/secret": "x" }, [clean])
    const secret = w.git.put({ kind: "blob", bytes: Buffer.from("x") })
    await w.time.run(w.save("ada/p", "b", null, leaked))
    await w.time.run(w.fs.createBranch(ada, "ada/p", "c", { requestId: "c", from: { branch: "b" } }))
    const gone = [(await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", leaked))).id]
    const mine = w.git.commit({ a: "2" }, [clean])
    await w.time.run(w.save("ada/p", "c", leaked, mine, { force: true }))
    gone.push(...(await w.time.run(w.fs.listTrash(ada, "ada/p", {}))).entries.map((e) => e.id).filter((id) => !gone.includes(id)))
    expect(gone).toHaveLength(2)
    for (const id of gone) await w.time.run(w.fs.purgeTrash(ada, "ada/p", id))
    expect(await w.time.run(tag(w.fs.getCommit(ada, "ada/p", leaked)))).toBe("object_not_found")
    expect(await w.time.run(tag(w.fs.readTree(ada, "ada/p", leaked, { depth: "all" })))).toBe("object_not_found")
    expect(await w.time.run(tag(w.fs.readBlob(ada, "ada/p", secret)))).toBe("object_not_found")
    expect(await w.time.run(tag(w.fs.createBranch(ada, "ada/p", "again", { requestId: "r", from: { commit: leaked } })))).toBe("objects_missing")
    expect((await w.time.run(w.fs.getBranch(ada, "ada/p", "c"))).base).toBeNull()
    expect(checkStores(w.stores)).toEqual([])
  })
  it("answers a repeated delete the same way, however often the branch was replaced before", async () => {
    const w = await world()
    await w.time.run(w.save("ada/p", "main", null, w.git.commit({ a: "0" }, [])))
    const heads = [w.git.commit({ a: "1" }, []), w.git.commit({ a: "2" }, [])]
    for (const head of heads) await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
    await w.time.run(w.fs.push(ada, "ada/p", "b", { expectedHead: null, head: heads[0]! }))
    for (let i = 0; i < 1_002; i++) await w.time.run(w.fs.push(ada, "ada/p", "b", { expectedHead: heads[i % 2]!, head: heads[(i + 1) % 2]!, force: true }))
    const gone = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", heads[0]!))
    expect(await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", heads[0]!))).toEqual(gone)
  }, 60_000)
  it("keeps showing where a branch left its base after the base is gone, while that is still beneath it", async () => {
    const w = await world()
    const first = w.git.commit({ a: "1" }, [])
    await w.time.run(w.save("ada/p", "main", null, first))
    const stacked = w.git.commit({ a: "1", b: "b" }, [first])
    await w.time.run(w.save("ada/p", "b", null, stacked))
    await w.time.run(w.fs.createBranch(ada, "ada/p", "c", { requestId: "c", from: { branch: "b" } }))
    const mine = w.git.commit({ a: "1", b: "b", c: "c" }, [stacked])
    await w.time.run(w.save("ada/p", "c", stacked, mine))
    await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", stacked))
    const amended = w.git.commit({ a: "1", b: "b", c: "d" }, [stacked])
    await w.time.run(w.save("ada/p", "c", mine, amended, { force: true }))
    expect((await w.time.run(w.fs.getBranch(ada, "ada/p", "c"))).base).toEqual({ branch: "b", commit: stacked, head: null, behind: false })
  })
  it("finishes a purge that crashed, when nobody asks again", async () => {
    const start = async () => {
      const w = await world()
      const first = w.git.commit({ a: "1" }, [])
      await w.time.run(w.save("ada/p", "main", null, first))
      const mine = w.git.commit({ secret: "x", "d/e": "f" }, [first])
      await w.time.run(w.save("ada/p", "b", null, mine))
      const { id } = await w.time.run(w.fs.deleteBranch(ada, "ada/p", "b", mine))
      return { w, id, mine }
    }
    const whole = await start()
    whole.w.stores.writes = 0
    await whole.w.time.run(whole.w.fs.purgeTrash(ada, "ada/p", whole.id))
    for (let n = 2; n <= whole.w.stores.writes; n++) {
      const { w, id, mine } = await start()
      w.stores.writes = 0
      w.stores.fuse = { n, when: "before" }
      expect(await w.time.run(tag(w.fs.purgeTrash(ada, "ada/p", id)))).toBe("HubStorageError")
      w.stores.fuse = undefined
      // Given up from the first write on, whether or not the rest has run.
      expect((await w.time.run(w.fs.listTrash(ada, "ada/p", {}))).entries).toEqual([])
      expect(await w.time.run(tag(w.fs.restoreBranch(ada, "ada/p", id)))).toBe("trash_not_found")
      await w.time.run(w.fs.collect("ada/p"))
      expect(await w.time.run(tag(w.fs.getCommit(ada, "ada/p", mine)))).toBe("object_not_found")
      expect(w.stores.rows("fs_trash")).toEqual([])
      expect(checkStores(w.stores)).toEqual([])
    }
  })
  it("cannot strand a push that verified before the sweep", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = rng(seed)
      const w = await world()
      const head = w.git.commit({ a: "1", "d/x": "2" }, [])
      await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
      w.time.now += 2 * DAY
      w.stores.pause = () => (random.int(3) === 0 ? Effect.yieldNow : Effect.void)
      const push = tag(w.fs.push(ada, "ada/p", "main", { expectedHead: null, head })).pipe(Effect.catchCause(() => Effect.succeed("saved")))
      const [outcome] = await w.time.run(Effect.all([push, w.fs.collect("ada/p"), w.fs.collect("ada/p")], { concurrency: "unbounded" }))
      expect([seed, checkStores(w.stores)]).toEqual([seed, []])
      expect(["saved", "objects_missing"]).toContain(outcome)
      expect(recoverable(w.stores, "ada/p").has(head)).toBe(outcome === "saved")
    }
  })
})

interface Moved {
  readonly key: string
  readonly from: string | null
  readonly to: string | null
  readonly revision: number
}

/** Uploads that must be refused whole, whoever is asking. */
const HOSTILE: ReadonlyArray<Uint8Array> = (() => {
  const oid = hashObject("blob", Buffer.from("1"))
  const named = (name: string, mode = 0o100644) => writePack([{ kind: "blob", bytes: Buffer.from("1") }, { kind: "tree", bytes: encodeTree([{ name, mode, oid }]) }])
  const zeros = (kind: "tree" | "blob" | "commit", count: number, size: number) => writePack(Array.from({ length: count }, () => ({ kind, bytes: new Uint8Array(size) })))
  return [
    ...[".git", ".GIT ", "git~1", ".g\u200cit", ".git::$INDEX_ALLOCATION", "a\\b", "..", "n".repeat(4_097)].map((name) => named(name)),
    named(".gitmodules", 0o120000),
    named("fifo", 0o010644),
    zeros("tree", 4, 100_000),
    zeros("blob", 11, 100_000),
    zeros("blob", 1, 100_001),
    zeros("commit", 1, 2_000),
    Buffer.from("PACK"),
    new Uint8Array(40)
  ]
})()
const FUZZ_LIMITS = { treeBytes: 100_000, objectBytes: 100_000, deltaPackInflatedBytes: 300_000, packInflatedBytes: 1_000_000 }

/** Trash lasts 30 days, and nothing acknowledged may leave it during a run. */
function later(w: World, random: Random): void {
  if (w.time.now < START + 27 * DAY) w.time.now += random.pick([HOUR, 25 * HOUR, 2 * DAY])
}

/** What collection removed while daemons were at work. */
interface Swept {
  objects: number
  packs: number
}

/** One daemon doing plausible and careless things. */
function actorStep(w: World, random: Random, seen: Map<string, FsBranch>, acked: Set<string>, given: Set<string>, moves: Array<Moved>, swept: Swept, faulty: boolean): Effect.Effect<void> {
  const { fs, git } = w
  const project = random.pick(["ada/p", "ada/q"])
  const name = random.pick(["main", "b", "c", "x/y"])
  const key = `${project}:${name}`
  const known = seen.get(key)
  const files = (): Files => Object.fromEntries(Array.from({ length: random.int(4) }, () => {
      const path = random.pick(["a", "b", "d/a", "d/e/f", "z"])
      const content = random.pick(["1", "2", "3", "long".repeat(50)])
      // A submodule with a file's ID, at paths where that file also appears, is the case a careless check skips.
      return [path, random.int(5) === 0 ? submodule(hashObject("blob", Buffer.from(content))) : content]
    }))
  const moved = (from: string | null, branch: FsBranch) => {
    seen.set(key, branch)
    acked.add(`${project} ${branch.head}`)
    if (from !== branch.head) moves.push({ key, from, to: branch.head, revision: branch.revision })
  }
  const op = random.int(18)
  const action: Effect.Effect<unknown, unknown> = Effect.suspend((): Effect.Effect<unknown, unknown> => {
    if (op <= 4) {
      const parent = known === undefined || random.int(8) === 0 ? [] : [known.head]
      const head = git.commit(files(), parent)
      const force = random.int(5) === 0
      const push = fs.push(ada, project, name, { expectedHead: known?.head ?? null, head, force })
      const all = Effect.andThen(fs.uploadPack(ada, project, git.pack(head, parent)), push)
      return Effect.map(random.int(3) === 0 ? Effect.andThen(all, push) : all, (r) => {
        if (r.applied) moved(r.previousHead, r.branch)
        else acked.add(`${project} ${head}`)
        // A repeat reports `applied: false`, so its move is recorded here.
        if (!r.applied && r.branch.head === head) moved(known?.head ?? null, r.branch)
        seen.set(key, r.branch)
      })
    }
    // An unrelated history: a branch leaves the one it started from, which someone may have deleted.
    if (op === 10 && known !== undefined) {
      const head = git.commit(files(), [])
      return Effect.map(Effect.andThen(fs.uploadPack(ada, project, git.pack(head)), fs.push(ada, project, name, { expectedHead: known.head, head, force: true })), (r) => moved(known.head, r.branch))
    }
    if (op === 5 || op === 11) return Effect.map(fs.createBranch(ada, project, name, { requestId: String(random.int(1e9)), from: { branch: random.pick(["main", "b", "c", "x/y"]) } }), (r) => moved(null, r.branch))
    if (op === 6 && known !== undefined) return Effect.map(fs.update(ada, project, name, { expectedHead: known.head }), (r) => (r.status === "current" ? seen.set(key, r.branch) : moved(r.previousHead, r.branch)))
    if (op === 7 && known !== undefined) return Effect.map(fs.deleteBranch(ada, project, name, known.head), () => seen.delete(key))
    if (op === 8)
      return Effect.flatMap(fs.listTrash(ada, project, {}), (t) => {
        const entry = t.entries[random.int(Math.max(1, t.entries.length))]
        return entry === undefined ? Effect.void : Effect.map(fs.restoreBranch(ada, project, entry.id), (b) => seen.set(`${project}:${b.name}`, b))
      })
    if (op === 9) return Effect.map(fs.collect(project), (r) => {
      swept.objects += r.objects
      swept.packs += r.packs
    })
    // Time passes in the middle of everyone's requests. With faults it waits for the end of the round: a request
    // that stops for a day and then crashes can leave bytes no row names.
    if (op >= 16) return faulty ? Effect.void : Effect.sync(() => later(w, random))
    if (op === 12)
      return Effect.flatMap(fs.listTrash(ada, project, {}), (t) => {
        const entry = t.entries[random.int(Math.max(1, t.entries.length))]
        if (entry === undefined) return Effect.void
        for (const oid of git.reach(entry.head)) given.add(`${project} ${oid}`)
        return fs.purgeTrash(ada, project, entry.id)
      })
    if (op === 13) {
      // Something is left out of the pack. If the Hub lacks it, the push must fail; `checkStores` sees it if not.
      const head = git.commit(files(), known === undefined ? [] : [known.head])
      const leave = random.pick([...git.reach(head)])
      return Effect.andThen(fs.uploadPack(ada, project, git.pack(head, [], [leave])), fs.push(ada, project, name, { expectedHead: known?.head ?? null, head, force: true })).pipe(
        Effect.map((r) => (moved(known?.head ?? null, r.branch), undefined))
      )
    }
    if (op === 14) return Effect.flatMap(Effect.flip(fs.uploadPack(ada, project, random.pick(HOSTILE))), (e) => (faulty || e instanceof FsError ? Effect.void : Effect.die(e)))
    if (op === 15) {
      const content = "big ".repeat(500 + random.int(2))
      const oid = git.put({ kind: "blob", bytes: Buffer.from(content) })
      const stream = deflateSync(content)
      const at = 1 + random.int(stream.length - 1)
      const head = git.commit({ ...files(), big: content }, known === undefined ? [] : [known.head])
      return Effect.gen(function* () {
        const parts = [yield* fs.uploadPart(ada, project, stream.subarray(0, at)), yield* fs.uploadPart(ada, project, stream.subarray(at))].map((p) => p.part)
        yield* fs.storeFile(ada, project, { oid, size: content.length, parts: random.int(4) === 0 ? parts.reverse() : parts })
        yield* fs.uploadPack(ada, project, git.pack(head, known === undefined ? [] : [known.head], [oid]))
        const r = yield* fs.push(ada, project, name, { expectedHead: known?.head ?? null, head })
        moved(r.previousHead, r.branch)
      })
    }
    return Effect.matchEffect(fs.getBranch(ada, project, name), { onSuccess: (b) => Effect.sync(() => seen.set(key, b)), onFailure: () => Effect.sync(() => seen.delete(key)) })
  })
  return Effect.matchEffect(action, {
    onSuccess: () => Effect.void,
    onFailure: (e) => {
      if (!(e instanceof FsError) && !faulty) return Effect.die(e)
      return Effect.sync(() => void seen.delete(key))
    }
  })
}

async function concurrent(seed: number, faulty: boolean) {
  const random = rng(seed)
  const w = await world(FUZZ_LIMITS)
  await w.time.run(w.fs.createProject(ada, { project: "ada/q", requestId: "q" }))
  const acked = new Set<string>()
  /** Whatever a purge gave up on purpose. It may still be held some other way. */
  const given = new Set<string>()
  const moves: Array<Moved> = []
  const swept: Swept = { objects: 0, packs: 0 }
  w.stores.pause = () => (random.int(4) === 0 ? Effect.yieldNow : Effect.void)
  for (let round = 0; round < 6; round++) {
    if (faulty) w.stores.fuse = { n: w.stores.writes + 1 + random.int(12), when: random.pick(["before", "after"] as const) }
    const actors = Array.from({ length: 4 }, () => {
      const seen = new Map<string, FsBranch>()
      return Effect.forEach([1, 2, 3, 4, 5, 6], () => Effect.suspend(() => actorStep(w, random, seen, acked, given, moves, swept, faulty)), { discard: true })
    })
    await w.time.run(Effect.all(actors, { concurrency: "unbounded", discard: true }))
    w.stores.fuse = undefined
    if (faulty) later(w, random)
    expect([seed, round, checkStores(w.stores)]).toEqual([seed, round, []])
  }
  // Whatever was acknowledged is still on a branch, in history, or in trash.
  for (const project of ["ada/p", "ada/q"]) {
    const kept = recoverable(w.stores, project)
    const lost = [...acked].filter((a) => a.startsWith(`${project} `) && !given.has(a) && !kept.has(a.slice(project.length + 1)))
    expect([seed, project, lost]).toEqual([seed, project, []])
  }
  return { w, moves, swept }
}

describe("a day's pause at any point of a request, with collection in it", () => {
  const requests: Record<string, (w: World) => Promise<() => Effect.Effect<unknown, unknown>>> = {
    upload: async (w) => {
      const pack = w.git.pack(w.git.commit({ a: "1", "d/b": "2" }, []))
      return () => w.fs.uploadPack(ada, "ada/p", pack)
    },
    part: async (w) => () => w.fs.uploadPart(ada, "ada/p", Buffer.from("piece")),
    push: async (w) => {
      const head = w.git.commit({ a: "1", "d/b": "2" }, [])
      await w.time.run(w.fs.uploadPack(ada, "ada/p", w.git.pack(head)))
      return () => w.fs.push(ada, "ada/p", "main", { expectedHead: null, head })
    },
    "large file": async (w) => {
      const content = randomBytes(3_000).toString("hex")
      const oid = w.git.put({ kind: "blob", bytes: Buffer.from(content) })
      const { part } = await w.time.run(w.fs.uploadPart(ada, "ada/p", deflateSync(content)))
      return () => w.fs.storeFile(ada, "ada/p", { oid, size: content.length, parts: [part] })
    }
  }
  // An upload has its bytes and must succeed. The others may have to say what is gone.
  it.each([["upload", ["ok"]], ["part", ["ok"]], ["push", ["ok", "objects_missing"]], ["large file", ["ok", "parts_missing"]]] as const)("%s", async (name, allowed) => {
    const seen = new Set<string>()
    for (let n = 1, reached = true; reached; n++) {
      const w = await world()
      const request = await requests[name]!(w)
      let step = 0
      reached = false
      w.stores.pause = () => {
        if (++step !== n) return Effect.void
        reached = true
        // Two days in which another request collects. The request goes on where it was.
        w.time.now += 2 * DAY
        return Effect.orDie(w.fs.collect("ada/p")).pipe(Effect.asVoid)
      }
      const outcome = await w.time.run(Effect.match(request(), { onSuccess: () => "ok", onFailure: (e) => (e instanceof FsError ? e.code : String((e as { _tag: string })._tag)) }))
      expect([name, n, checkStores(w.stores)]).toEqual([name, n, []])
      expect(allowed).toContain(outcome)
      seen.add(outcome)
    }
    // Every outcome was met, so the pauses did reach the points that matter.
    expect([...seen].sort()).toEqual([...allowed].sort())
  })
})

describe("damage", () => {
  it("is noticed when a row leads to another file's bytes, which are whole", async () => {
    const w = await world()
    const [a, b] = ["a", "b"].map((c) => w.git.put({ kind: "blob", bytes: Buffer.from(c.repeat(40)) })) as [string, string]
    const head = w.git.commit({ a: "a".repeat(40), b: "b".repeat(40) }, [])
    await w.time.run(w.save("ada/p", "main", null, head))
    const rows = new Map(w.stores.parsed<ObjectRow>("fs_object"))
    const { pack, offset, length, crc } = rows.get(`ada/${b}`)!
    w.stores.meta.set(`fs_object\u0000ada/${a}`, JSON.stringify({ ...rows.get(`ada/${a}`)!, pack, offset, length, crc }))
    expect(await w.time.run(tag(w.fs.readBlob(ada, "ada/p", a)))).toBe("HubCorruptionError")
    expect(Buffer.from((await w.time.run(w.fs.readBlob(ada, "ada/p", b))).bytes).toString()).toBe("b".repeat(40))
  })
  /** Stored content of every shape: a copy in its row, a range of a pack, and parts. */
  it.each(["small", "packed", "parts"])("is never served from %s content", async (shape) => {
    const w = await world()
    const content = randomBytes(shape === "small" ? 40 : 60_000).toString("hex")
    const oid = w.git.put({ kind: "blob", bytes: Buffer.from(content) })
    if (shape === "parts") {
      const stream = deflateSync(content)
      const parts: Array<string> = []
      for (const piece of [stream.subarray(0, 30_000), stream.subarray(30_000)]) parts.push((await w.time.run(w.fs.uploadPart(ada, "ada/p", piece))).part)
      await w.time.run(w.fs.storeFile(ada, "ada/p", { oid, size: content.length, parts }))
    }
    const head = w.git.commit({ f: content }, [])
    const held = shape === "parts" ? [oid] : []
    await w.time.run(w.fs.uploadPack(ada, "ada/p", writePack([...w.git.reach(head)].filter((o) => !held.includes(o)).map((o) => w.git.objects.get(o)!))))
    await w.time.run(w.fs.push(ada, "ada/p", "main", { expectedHead: null, head }))
    expect(checkStores(w.stores)).toEqual([])
    const read = w.fs.openFile(ada, "ada/p", oid).pipe(Effect.flatMap((file) => Stream.runCollect(file.read(0, file.size))))
    const exported = Effect.flatMap(w.fs.exportPack(ada, "ada/p", { want: [head], have: [] }), (p) => Stream.runCollect(p.bytes))
    expect(Buffer.concat([...(await w.time.run(read))]).toString()).toBe(content)
    const repo = new Repo()
    repo.gitBytes(["index-pack", "--stdin", "--strict"], Buffer.concat([...(await w.time.run(exported))]))
    expect(repo.gitBytes(["cat-file", "blob", oid]).toString()).toBe(content)

    const row = w.stores.parsed<ObjectRow>("fs_object").find(([key]) => key === `ada/${oid}`)![1]
    const start = w.stores.snapshot()
    const pack = w.stores.packs.get(`ada/${row.parts?.[1]!.pack ?? row.pack}`)!
    pack[row.parts === undefined ? row.offset + (row.length >> 1) : 5]! ^= 0xff
    expect(await w.time.run(tag(exported))).toBe("HubCorruptionError")
    if (shape !== "small") expect(await w.time.run(tag(read))).toBe("HubCorruptionError")
    if (shape === "small") {
      w.stores.restore(start)
      w.stores.meta.set(`fs_object\u0000ada/${oid}`, JSON.stringify({ ...row, data: Buffer.from(content.replace(/^./, "z")).toString("base64") }))
      expect(await w.time.run(tag(read))).toBe("HubCorruptionError")
    }
  })
})

describe("usage", () => {
  it("charges for bytes kept in a commit message, and refuses a commit over 1 MiB", async () => {
    const w = await world()
    const size = 900_000
    const head = w.git.commit({ a: "1" }, [], randomBytes(size / 2).toString("hex"))
    await w.time.run(w.save("ada/p", "main", null, head))
    expect((await w.time.run(w.fs.usage(ada, "ada"))).uniqueBytes).toBeGreaterThanOrEqual(size)
    const big = w.git.commit({ a: "1" }, [], "m".repeat(1 << 20))
    expect(await w.time.run(tag(w.fs.uploadPack(ada, "ada/p", w.git.pack(big))))).toBe("object_too_large")
  })
})

describe("four daemons at once", () => {
  it("are given only uploads that a quiet Hub refuses too, and it stores nothing of them", async () => {
    const w = await world(FUZZ_LIMITS)
    for (const pack of HOSTILE) expect(["invalid_pack", "invalid_object", "unsupported_path", "object_too_large", "pack_too_large"]).toContain(await w.time.run(tag(w.fs.uploadPack(ada, "ada/p", pack))))
    expect([w.stores.packs.size, w.stores.rows("fs_object"), w.stores.rows("fs_pack")]).toEqual([0, [], []])
  })
  const seeds = Number(process.env["FS_FUZZ_SEEDS"] ?? 60)
  it(`keeps every invariant and every acknowledged commit (${seeds} seeds)`, { timeout: 600_000 }, async () => {
    const total: Swept = { objects: 0, packs: 0 }
    for (let seed = 1; seed <= seeds; seed++) {
      const { w, moves, swept } = await concurrent(seed, false)
      total.objects += swept.objects
      total.packs += swept.packs
      // Compare-and-swap: no two moves of a branch started from the same revision of it.
      const byRevision = new Map<string, Moved>()
      for (const move of moves) {
        const at = `${move.key.split(":")[0]} ${move.revision}`
        const other = byRevision.get(at)
        expect([seed, at, other === undefined || (other.key === move.key && other.to === move.to)]).toEqual([seed, at, true])
        byRevision.set(at, move)
      }
      // Once everything ages out, storage holds exactly what branches reach.
      w.stores.pause = undefined
      w.time.now += 60 * DAY
      for (const project of ["ada/p", "ada/q", "ada/p"]) await w.time.run(w.fs.collect(project))
      expect([seed, checkStores(w.stores)]).toEqual([seed, []])
      for (const project of ["ada/p", "ada/q"]) expect([seed, project, strays(w.stores, project)]).toEqual([seed, project, []])
    }
    // Without this, a clock that stands still would let collection pass by doing nothing.
    expect(total.objects).toBeGreaterThan(10 * seeds)
    expect(total.packs).toBeGreaterThan(5 * seeds)
  })
  it(`survives a failed or unanswered write in every round (${seeds} seeds)`, { timeout: 600_000 }, async () => {
    let objects = 0
    for (let seed = 1_001; seed <= 1_000 + seeds; seed++) objects += (await concurrent(seed, true)).swept.objects
    expect(objects).toBeGreaterThan(5 * seeds)
  })
})

describe("creating a branch", () => {
  it("costs the same number of reads and writes at any project size", async () => {
    const cost = async (files: number) => {
      const w = await world()
      await w.time.run(w.save("ada/p", "main", null, w.git.commit(Object.fromEntries(Array.from({ length: files }, (_, i) => [`d${i % 40}/f${i}`, String(i)])), [])))
      let reads = 0
      w.stores.pause = () => Effect.sync(() => void reads++)
      w.stores.writes = 0
      await w.time.run(w.fs.createBranch(ada, "ada/p", "b", { requestId: "b" }))
      return { reads, writes: w.stores.writes }
    }
    const small = await cost(10)
    expect(small.writes).toBe(1)
    expect(await cost(5_000)).toEqual(small)
  })
})

describe("shortcuts for speed", () => {
  it("lists changed branches while one of them is deleted", async () => {
    const w = await world()
    const head = w.git.commit({ a: "1" }, [])
    for (const name of ["a", "b", "c"]) await w.time.run(w.save("ada/p", name, null, head))
    let scanned = false
    w.stores.scanning = (ns) => Effect.sync(() => void (scanned ||= ns === "fs_branch_rev"))
    // The first read after the index was scanned is the one that fetches the branches it named.
    w.stores.pause = () => {
      if (!scanned) return Effect.void
      w.stores.pause = undefined
      return Effect.asVoid(Effect.orDie(w.fs.deleteBranch(ada, "ada/p", "a", head)))
    }
    const first = await w.time.run(w.fs.listBranches(ada, "ada/p", { since: 0, limit: 1 }))
    expect(w.stores.pause).toBeUndefined()
    expect(first.branches).toEqual([])
    expect(first.next).toBe("a")
    const second = await w.time.run(w.fs.listBranches(ada, "ada/p", { since: 0, limit: 5, after: first.next! }))
    expect(second.branches.map((b) => b.name)).toEqual(["b", "c"])
    // Whoever goes on from the revision of the first page hears of the deletion.
    expect((await w.time.run(w.fs.listBranches(ada, "ada/p", { since: first.revision }))).deleted).toEqual(["a"])
  })
  it("reads ahead in a deep listing by bytes, not by folders", async () => {
    const w = await world()
    const each = 1 << 20
    const folders = Array.from({ length: 12 }, () => {
      const count = Math.floor(each / 36)
      const oids = randomBytes(20 * count)
      return encodeTree(Array.from({ length: count }, (_, i) => ({ name: `f${String(i).padStart(7, "0")}`, mode: 0o100644, oid: oids.toString("hex", i * 20, i * 20 + 20) })))
    })
    for (const bytes of folders) await w.time.run(w.fs.uploadPack(ada, "ada/p", writePack([{ kind: "tree", bytes }])))
    const root = encodeTree(folders.map((bytes, i) => ({ name: `d${String(i).padStart(2, "0")}`, mode: 0o040000, oid: hashObject("tree", bytes) })))
    await w.time.run(w.fs.uploadPack(ada, "ada/p", writePack([{ kind: "tree", bytes: root }])))
    let read = 0
    for (const [key, pack] of w.stores.packs) {
      const slice = pack.slice.bind(pack)
      w.stores.packs.set(key, Object.assign(pack, { slice: (from: number, to: number) => { read += to - from; return slice(from, to) } }))
    }
    const page = Buffer.from(await w.time.run(w.fs.readTree(ada, "ada/p", hashObject("tree", root), { depth: "all", limit: 256 })))
    expect(page.readUInt32LE(8)).toBe(256)
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThan(6 * each)
  })
  it("limits a commit or folder that a delta makes as it limits any other", async () => {
    const w = await world({ commitBytes: 2_000, treeBytes: 2_000 })
    const commit = Buffer.from(`tree ${"0".repeat(40)}\nauthor a <a@example.invalid> 1 +0000\ncommitter a <a@example.invalid> 1 +0000\n\n${"m".repeat(1_500)}`)
    await w.time.run(w.fs.uploadPack(ada, "ada/p", writePack([{ kind: "commit", bytes: commit }])))
    const grow = (added: number) => w.fs.uploadPack(ada, "ada/p", deltaPack({ kind: "commit", base: commit, copied: commit.byteLength, added: Buffer.alloc(added, "n") }))
    expect(commit.byteLength + 100).toBeLessThan(2_000)
    await w.time.run(grow(100))
    expect(await w.time.run(tag(grow(1_000)))).toBe("object_too_large")
  })
})

describe("base after push", () => {
  for (const base of ["main", "parent"]) {
    for (const { label, tip, common } of histories) {
      it(`${base} / ${label}`, async () => {
        const w = await world()
        const ids = history(w.git)
        await w.time.run(w.save("ada/p", "main", null, ids.C1))
        if (base !== "main") await w.time.run(w.fs.createBranch(ada, "ada/p", base, { requestId: "parent" }))
        await w.time.run(w.fs.createBranch(ada, "ada/p", "work", { requestId: "work", from: { branch: base } }))
        await w.time.run(w.save("ada/p", base, ids.C1, ids.B))
        const saved = await w.time.run(w.save("ada/p", "work", ids.C1, ids[tip]))
        expect(saved.branch.base).toEqual({ branch: base, commit: ids[common], head: ids.B, behind: common !== "B" })
        expect(checkStores(w.stores)).toEqual([])
      })
    }
  }
})

describe("filtered pages", () => {
  it("walks every subset of a directory in order across page sizes", async () => {
    const { fs, time } = await world()
    const projects = ["ada/p", "ada/q", "ada/r", "ada/s", "ada/t"]
    for (const project of projects.slice(1)) await time.run(fs.createProject(ada, { project, requestId: project.split("/")[1]! }))
    for (let mask = 0; mask < 1 << projects.length; mask++) {
      const allowedRepos = projects.filter((_, i) => (mask & (1 << i)) !== 0)
      for (const limit of [1, 2, 3, 5]) {
        const seen: string[] = []
        let after: string | undefined
        for (;;) {
          const page = await time.run(fs.listProjects({ ...ada, allowedRepos }, { limit, after }))
          expect(page.projects.length).toBeLessThanOrEqual(limit)
          seen.push(...page.projects.map((p) => p.project))
          expect(seen).toEqual(allowedRepos.slice(0, seen.length))
          if (page.next === null) break
          expect(page.projects.length).toBeGreaterThan(0)
          expect(page.next).toBe(seen.at(-1))
          after = page.next
        }
        expect(seen).toEqual(allowedRepos)
      }
    }
  })

  it("skips a run of expired deletions before paging through recoverable ones", async () => {
    const { fs, time, git, save } = await world({ trashDays: 1 })
    const head = git.commit({ a: "one" }, [])
    await time.run(save("ada/p", "main", null, head))
    // Entries of one name sort by revision, independent of the clock.
    const remove = async (requestId: string) => {
      await time.run(fs.createBranch(ada, "ada/p", "temp", { requestId }))
      return time.run(fs.deleteBranch(ada, "ada/p", "temp", head))
    }
    for (let i = 0; i < 7; i++) await remove("old" + i)
    time.now += DAY
    const live = [await remove("first"), await remove("second"), await remove("third")]
    for (const limit of [1, 2, 3, 4]) {
      let after: string | undefined
      for (let i = 0; i < live.length; i += limit) {
        const page = await time.run(fs.listTrash(ada, "ada/p", { after, limit }))
        expect(page.entries).toEqual(live.slice(i, i + limit))
        expect(page.next).toBe(i + limit < live.length ? live[i + limit - 1]!.id : null)
        after = page.next ?? undefined
      }
    }
    time.now += DAY
    expect(await time.run(fs.listTrash(ada, "ada/p", { limit: 1 }))).toEqual({ entries: [], next: null })
  })
})

it("advances a single result at a time when the byte budget is smaller than a row", async () => {
  const { fs, time, git, save } = await world({ pageBytes: 1 })
  await time.run(fs.createProject(ada, { project: "ada/q", requestId: "q" }))
  const first = await time.run(fs.listProjects(ada, {}))
  expect(first).toMatchObject({ projects: [{ project: "ada/p" }], next: "ada/p" })
  expect(await time.run(fs.listProjects(ada, { after: first.next! }))).toMatchObject({ projects: [{ project: "ada/q" }], next: null })
  const head = git.commit({ a: "one" }, [])
  await time.run(save("ada/p", "main", null, head))
  for (const requestId of ["a", "b"]) {
    await time.run(fs.createBranch(ada, "ada/p", "temp", { requestId }))
    await time.run(fs.deleteBranch(ada, "ada/p", "temp", head))
  }
  const trash = await time.run(fs.listTrash(ada, "ada/p", {}))
  expect(trash.entries).toHaveLength(1)
  expect(trash.next).toBe(trash.entries[0]!.id)
  const last = await time.run(fs.listTrash(ada, "ada/p", { after: trash.next! }))
  expect(last.entries).toHaveLength(1)
  expect(last.entries[0]!.id).not.toBe(trash.next)
  expect(last.next).toBeNull()
})
