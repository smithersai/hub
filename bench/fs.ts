/**
 * Cost and limits of Hub storage: the snapshot engine (`Hub`) against `HubFs`.
 *
 *   pnpm run build && node bench/fs.ts <section> [--files N] [--bytes N] [--json out.json]
 *
 * Sections: before | after | branches | commits | pack | workerd | unpack | large
 *
 * Operations are counted at the store interfaces. An R2 write is one PUT, an R2 read
 * one GET, and a row is one key read, written or deleted: what Cloudflare bills for a
 * table without a rowid. Times come from this machine and say nothing about Workers.
 */
import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { cpus, tmpdir } from "node:os"
import { join } from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { Hub, HubFs, HubFsLive, HubLive, MetadataStore, MetadataStoreMemory, MetadataStoreSqlite, ObjectStore, PackStore, PackStoreDisk, PackStoreMemory, sha256Hex, signAuthToken } from "../dist/esm/index.js"

const argv = process.argv.slice(2)
const option = (name: string, fallback: string): string => {
  const at = argv.indexOf(`--${name}`)
  return at < 0 ? fallback : argv[at + 1]!
}
const section = argv[0] ?? ""
const FILES = Number(option("files", "10000"))
/** 0 means source-like sizes; anything else is every file's size, for runs about counts. */
const BYTES = Number(option("bytes", "0"))
const run = Effect.runPromise
const actor = "ada"
const caller = { actor }

/** Source-like text of 200 bytes to 16 KiB, mean about 4 KiB, different for every file. */
function fileText(seed: number): Buffer {
  let state = (seed * 2654435761) >>> 0 || 1
  const next = (): number => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  const words = ["const", "return", "value", "import", "function", "state", "=>", "{", "}", "string", "number", "await", "path", "if", "null"]
  const size = BYTES > 0 ? BYTES : 200 + Math.floor(((next() / 2 ** 32) * (next() / 2 ** 32)) * 15_800)
  let text = `// file ${seed}\n`
  while (text.length < size) text += `${words[next() % words.length]}${next() % 7 === 0 ? `_${(next() % 100_000).toString(36)}` : ""}${next() % 9 === 0 ? "\n  " : " "}`
  return Buffer.from(text)
}
const pathOf = (i: number): string => `packages/p${i % 97}/src/m${Math.floor(i / 97) % 31}/file${i}.ts`

interface Counts { r2Writes: number; r2Reads: number; r2BytesWritten: number; r2BytesRead: number; rowsWritten: number; rowsRead: number; rowBytes: number }
const zero = (): Counts => ({ r2Writes: 0, r2Reads: 0, r2BytesWritten: 0, r2BytesRead: 0, rowsWritten: 0, rowsRead: 0, rowBytes: 0 })
const counts = zero()
const take = (): Counts => {
  const copy = { ...counts }
  Object.assign(counts, zero())
  return copy
}
async function timed<A>(work: () => Promise<A>): Promise<{ value: A; ms: number; counts: Counts }> {
  take()
  const start = performance.now()
  const value = await work()
  return { value, ms: Math.round((performance.now() - start) * 100) / 100, counts: take() }
}

const wrote = (key: string, value: string) => {
  counts.rowsWritten += 1
  counts.rowBytes += key.length + value.length
}

const counted = Layer.effect(MetadataStore)(Effect.gen(function* () {
    const meta = yield* MetadataStore
    return MetadataStore.of({
      ...meta,
      get: (ns, k) => (counts.rowsRead++, meta.get(ns, k)),
      getMany: (ns, ks) => ((counts.rowsRead += ks.length), meta.getMany(ns, ks)),
      put: (ns, k, v) => (wrote(k, v), meta.put(ns, k, v)),
      del: (ns, k) => (counts.rowsWritten++, meta.del(ns, k)),
      createIfAbsent: (ns, k, v) => (counts.rowsRead++, wrote(k, v), meta.createIfAbsent(ns, k, v)),
      compareAndSwap: (ns, k, a, b) => (counts.rowsRead++, wrote(k, b), meta.compareAndSwap(ns, k, a, b)),
      list: (ns, p) => Effect.tap(meta.list(ns, p), (rows) => Effect.sync(() => (counts.rowsRead += rows.length))),
      scan: (ns, r) => Effect.tap(meta.scan(ns, r), (rows) => Effect.sync(() => (counts.rowsRead += rows.length))),
      atomic: (tx) => {
        counts.rowsRead += tx.checks.length
        counts.rowsWritten += tx.deletes?.length ?? 0
        for (const w of tx.writes) wrote(w.key, w.valueJson)
        return meta.atomic(tx)
      }
    })
}))

/** Contents in memory: the snapshot engine writes one object per file, and fsyncing 200,000 would time the disk. */
const objectStore = (() => {
  const blobs = new Map<string, Uint8Array>()
  return ObjectStore.of({
    put: (bytes) => Effect.sync(() => {
      const sha = sha256Hex(bytes)
      if (!blobs.has(sha)) {
        counts.r2Writes++
        counts.r2BytesWritten += bytes.byteLength
        blobs.set(sha, bytes)
      }
      return sha
    }),
    get: (sha) => Effect.sync(() => {
      const bytes = blobs.get(sha)!
      counts.r2Reads++
      counts.r2BytesRead += bytes.byteLength
      return bytes
    }),
    has: (sha) => Effect.sync(() => blobs.has(sha))
  })
})()

const packStore = Layer.effect(PackStore)(Effect.gen(function* () {
    const packs = yield* PackStore
    return PackStore.of({
      put: (a, id, b) => (counts.r2Writes++, (counts.r2BytesWritten += b.byteLength), packs.put(a, id, b)),
      read: (a, id, o, l) => (counts.r2Reads++, (counts.r2BytesRead += l), packs.read(a, id, o, l)),
      remove: packs.remove
    })
}))

async function open(directory: string, limits = {}) {
  // `--stores memory` leaves out this machine's fsync, so only the Hub's own work is timed.
  const memory = option("stores", "disk") === "memory"
  report["stores"] = memory ? "memory" : "sqlite and disk, fsync on"
  const stores = Layer.mergeAll(
    counted.pipe(Layer.provide(memory ? MetadataStoreMemory : MetadataStoreSqlite(join(directory, "meta.db")))),
    packStore.pipe(Layer.provide(memory ? PackStoreMemory : PackStoreDisk(join(directory, "packs")))),
    Layer.succeed(ObjectStore, objectStore)
  )
  // The scope is never closed: the process ends first.
  const context = await run(Layer.buildWithScope(Layer.mergeAll(HubLive, HubFsLive(limits)).pipe(Layer.provide(stores)), await run(Scope.make())))
  return { hub: Context.get(context, Hub), fs: Context.get(context, HubFs) }
}

function git(cwd: string, args: Array<string>, input?: Buffer | string): Buffer {
  return execFileSync("git", args, { cwd, input, maxBuffer: 1 << 30, env: { PATH: process.env["PATH"], HOME: cwd, PWD: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })
}

/** A repository made by `git fast-import`, one commit per call. */
function importCommit(repo: string, from: string | undefined, files: Iterable<readonly [string, Buffer]>, n: number): string {
  const parts: Array<Buffer> = [Buffer.from(`commit refs/heads/main\nmark :1\ncommitter Ada <a@b> ${1_700_000_000 + n} +0000\ndata 1\nm\n${from === undefined ? "" : `from ${from}\n`}`)]
  for (const [path, bytes] of files) parts.push(Buffer.from(`M 100644 inline ${path}\ndata ${bytes.length}\n`), bytes, Buffer.from("\n"))
  git(repo, ["fast-import", "--quiet", "--force"], Buffer.concat(parts))
  return git(repo, ["rev-parse", "main"]).toString().trim()
}

/** What the protocol tells a daemon to do: whole objects, about 8 MiB a pack, at most 20,000 objects. */
function* importPacks(repo: string, head: string): Generator<Buffer> {
  const oids = git(repo, ["rev-list", "--objects", "--no-object-names", head])
  const sizes = git(repo, ["cat-file", "--batch-check=%(objectname) %(objectsize:disk)"], oids).toString().trim().split("\n")
  let chunk: Array<string> = []
  let bytes = 0
  for (const line of sizes) {
    const [oid, size] = line.split(" ")
    if (chunk.length > 0 && (bytes + Number(size) > 8 * 1024 * 1024 || chunk.length === 20_000)) {
      yield git(repo, ["pack-objects", "--stdout", "-q", "--window=0", "--no-reuse-delta"], chunk.join("\n") + "\n")
      chunk = []
      bytes = 0
    }
    chunk.push(oid!)
    bytes += Number(size)
  }
  yield git(repo, ["pack-objects", "--stdout", "-q", "--window=0", "--no-reuse-delta"], chunk.join("\n") + "\n")
}

const R2_WRITE = 4.5 / 1e6
const R2_READ = 0.36 / 1e6
const R2_GB = 0.0185
const ROW_WRITE = 1 / 1e6
const ROW_READ = 0.001 / 1e6
const ROW_GB = 0.2
const dollars = (c: Counts) => ({
  operations: c.r2Writes * R2_WRITE + c.r2Reads * R2_READ + c.rowsWritten * ROW_WRITE + c.rowsRead * ROW_READ,
  storagePerMonth: (c.r2BytesWritten / 1e9) * R2_GB + (c.rowBytes / 1e9) * ROW_GB
})
const report: Record<string, unknown> = { section, files: FILES, bytes: BYTES, machine: cpus()[0]?.model, node: process.version, at: new Date().toISOString() }
const note = (name: string, r: { ms: number; counts: Counts }, extra: object = {}) => {
  report[name] = { ms: r.ms, ...r.counts, ...dollars(r.counts), ...extra }
  process.stdout.write(`${name.padEnd(28)} ${JSON.stringify(report[name])}\n`)
}
const quantile = (sorted: Array<number>, q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! * 1000) / 1000
const spread = (times: Array<number>) => {
  const s = [...times].sort((a, b) => a - b)
  return { n: s.length, p50: quantile(s, 0.5), p95: quantile(s, 0.95), p99: quantile(s, 0.99), max: quantile(s, 1) }
}

const directory = mkdtempSync(join(tmpdir(), "hubfs-bench-"))
try {
  if (section === "before") {
    const { hub } = await open(directory)
    await run(hub.createRepo({ actor, org: "ada", name: "r", visibility: "private" }))
    const delta: Array<{ path: string; op: "put"; mode: number; size: number; sha256: string }> = []
    note("upload every file", await timed(async () => {
      for (let i = 0; i < FILES; i++) {
        const bytes = fileText(i)
        delta.push({ path: pathOf(i), op: "put", mode: 0o100644, size: bytes.length, sha256: await run(hub.putBlob(actor, bytes)) })
      }
    }))
    note("import commit", await timed(() => run(hub.commit({ actor, repoId: "ada/r", targetRef: "main", message: "import", delta }))))
    const sha = await run(hub.putBlob(actor, Buffer.from("edited")))
    note("commit one file", await timed(() => run(hub.commit({ actor, repoId: "ada/r", targetRef: "main", message: "edit", delta: [{ path: pathOf(5), op: "put", mode: 0o100644, size: 6, sha256: sha }] }))))
  }
  if (section === "after") {
    const repo = mkdtempSync(join(tmpdir(), "hubfs-bench-git-"))
    try {
      git(repo, ["init", "-q", "-b", "main"])
      const first = importCommit(repo, undefined, (function* () { for (let i = 0; i < FILES; i++) yield [pathOf(i), fileText(i)] as const })(), 0)
      const { fs } = await open(directory)
      await run(fs.createProject(caller, { project: "ada/r", requestId: "r" }))
      const total = zero()
      let packs = 0
      let slowest = 0
      let ms = 0
      for (const pack of importPacks(repo, first)) {
        const r = await timed(() => run(fs.uploadPack(caller, "ada/r", pack)))
        packs++
        ms += r.ms
        slowest = Math.max(slowest, r.ms)
        for (const k of Object.keys(total) as Array<keyof Counts>) total[k] += r.counts[k]
      }
      note("upload packs", { ms: Math.round(ms), counts: total }, { packs, slowestPackMs: slowest })
      note("push (verify and save)", await timed(() => run(fs.push(caller, "ada/r", "main", { expectedHead: null, head: first }))))
      report["usage"] = await run(fs.usage(caller, "ada"))
      const second = importCommit(repo, first, [[pathOf(5), Buffer.from("edited")]], 1)
      const thin = git(repo, ["pack-objects", "--revs", "--stdout", "-q", "--thin"], `${second}\n^${first}\n`)
      note("commit one file", await timed(async () => {
        await run(fs.uploadPack(caller, "ada/r", thin))
        await run(fs.push(caller, "ada/r", "main", { expectedHead: first, head: second }))
      }), { packBytes: thin.length })
      note("create a branch", await timed(() => run(fs.createBranch(caller, "ada/r", "b", { requestId: "b" }))))
      note("list the root folder", await timed(() => run(fs.readTree(caller, "ada/r", second, { depth: "1" }))))
      note("list 10,000 entries deep", await timed(() => run(fs.readTree(caller, "ada/r", second, { depth: "all" }))))
      note("compare two commits", await timed(() => run(fs.compare(caller, "ada/r", first, second, {}))))
      if (option("repeat", "yes") === "yes") note("repeat every upload", await timed(async () => { for (const pack of importPacks(repo, first)) await run(fs.uploadPack(caller, "ada/r", pack)) }))
      report["usageAfterRepeat"] = await run(fs.usage(caller, "ada"))
      const { runForEach } = await import("effect/Stream")
      note("export a full clone", await timed(async () => {
        const out = await run(fs.exportPack(caller, "ada/r", { want: [second], have: [] }))
        await run(runForEach(out.bytes, () => Effect.void))
      }))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  }
  if (section === "branches") {
    const { fs } = await open(directory)
    await run(fs.createProject(caller, { project: "ada/r", requestId: "r" }))
    const repo = mkdtempSync(join(tmpdir(), "hubfs-bench-git-"))
    git(repo, ["init", "-q", "-b", "main"])
    const head = importCommit(repo, undefined, [["a", Buffer.from("a")]], 0)
    for (const pack of importPacks(repo, head)) await run(fs.uploadPack(caller, "ada/r", pack))
    rmSync(repo, { recursive: true, force: true })
    await run(fs.push(caller, "ada/r", "main", { expectedHead: null, head }))
    let made = 0
    for (const goal of [1_000, 10_000, 100_000].filter((n) => n <= FILES)) {
      const times: Array<number> = []
      while (made < goal) {
        const start = performance.now()
        await run(fs.createBranch(caller, "ada/r", `agent/${made}`, { requestId: String(made) }))
        times.push(performance.now() - start)
        made++
      }
      const page = await timed(() => run(fs.listBranches(caller, "ada/r", { limit: 1_000 })))
      const { revision } = page.value
      await run(fs.createBranch(caller, "ada/r", `one-more-${goal}`, { requestId: "x" }))
      const since = await timed(() => run(fs.listBranches(caller, "ada/r", { since: revision })))
      const catalog = await timed(() => run(fs.listProjects(caller, {})))
      report[`${goal} branches`] = { createMs: spread(times.slice(-1_000)), firstPage: { ms: page.ms, rowsRead: page.counts.rowsRead }, since: { ms: since.ms, rowsRead: since.counts.rowsRead }, catalog: { ms: catalog.ms, rowsRead: catalog.counts.rowsRead } }
      process.stdout.write(`${goal} branches ${JSON.stringify(report[`${goal} branches`])}\n`)
    }
  }
  if (section === "commits") {
    const { fs } = await open(directory)
    const { Client } = await import("../test/support/fsClient.ts")
    const client = new Client()
    await run(fs.createProject(caller, { project: "ada/r", requestId: "r" }))
    const base = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`d${i % 10}/f${i}`, `${i}`]))
    const root = client.commit(base, [])
    await run(fs.uploadPack(caller, "ada/r", client.pack(root)))
    await run(fs.push(caller, "ada/r", "main", { expectedHead: null, head: root }))
    for (const lanes of [1, 8, 64]) {
      const each = Math.ceil(FILES / lanes)
      const work = await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
        await run(fs.createBranch(caller, "ada/r", `l${lanes}-${lane}`, { requestId: "x" }))
        let head = root
        return Array.from({ length: each }, (_, i) => {
          const next = client.commit({ ...base, [`d1/lane${lane}`]: `${lanes} ${i}` }, [head])
          const step = { pack: client.pack(next, [head]), from: head, to: next }
          head = next
          return step
        })
      }))
      const times: Array<number> = []
      const start = performance.now()
      await Promise.all(work.map(async (steps, lane) => {
        for (const step of steps) {
          const from = performance.now()
          await run(fs.uploadPack(caller, "ada/r", step.pack))
          await run(fs.push(caller, "ada/r", `l${lanes}-${lane}`, { expectedHead: step.from, head: step.to }))
          times.push(performance.now() - from)
        }
      }))
      const seconds = (performance.now() - start) / 1000
      const c = take()
      report[`${lanes} branches at once`] = { commits: times.length, perSecond: Math.round(times.length / seconds), ms: spread(times), perCommit: { r2Writes: c.r2Writes / times.length, rowsWritten: c.rowsWritten / times.length, rowsRead: c.rowsRead / times.length } }
      process.stdout.write(`${lanes} branches at once ${JSON.stringify(report[`${lanes} branches at once`])}\n`)
    }
  }
  if (section === "pack") {
    // One request at its limit, in this process, so `/usr/bin/time -l` reads its peak memory.
    const kind = option("kind", "small")
    const { fs } = await open(directory)
    const { writePack } = await import("../src/internal/gitPack.ts")
    const { randomBytes } = await import("node:crypto")
    await run(fs.createProject(caller, { project: "ada/r", requestId: "r" }))
    if (kind !== "none") {
      const pack = kind === "small"
        ? writePack(Array.from({ length: 20_000 }, (_, i) => ({ kind: "blob" as const, bytes: Buffer.concat([randomBytes(1_500), Buffer.from(String(i))]) })))
        : kind === "inflated"
          // As much as a pack may inflate to. The Hub checks it in one go, so this is also how long nobody else is answered.
          ? writePack(Array.from({ length: 20_000 }, (_, i) => ({ kind: "blob" as const, bytes: Buffer.concat([Buffer.alloc(13_000, "abcdefg "), Buffer.from(String(i))]) })))
          : writePack([{ kind: "blob", bytes: randomBytes(32 * 1024 * 1024 - 20_000) }])
      note(`upload one ${kind} pack`, await timed(() => run(fs.uploadPack(caller, "ada/r", pack))), { packBytes: pack.byteLength })
    }
    report["peakRssBytes"] = process.resourceUsage().maxRSS * 1024
    process.stdout.write(`peak RSS ${report["peakRssBytes"]}\n`)
  }
  if (section === "workerd" || section === "unpack" || section === "large") {
    // Heap and buffers of the one isolate that runs every object, garbage included.
    // Cloudflare's 128 MB limit is about this number, and is not enforced here.
    const { startWorkerd } = await import("../test/support/workerd.ts")
    const { sendLarge } = await import("../test/support/largeFile.ts")
    const { encodeCommit, encodeTree, hashObject } = await import("../src/internal/gitObject.ts")
    const { writePack } = await import("../src/internal/gitPack.ts")
    const { randomBytes } = await import("node:crypto")
    const secret = "bench-secret-of-32-bytes-exactly"
    const hub = await startWorkerd(secret)
    const token = (who: string) => signAuthToken(secret, { actor: who, iatMs: Date.now() - 1_000, expMs: Date.now() + 3_600_000 })
    const people = ["ada", "bob", "cal", "dee"]
    const send = async (who: string, method: string, path: string, body?: BodyInit): Promise<Response> => {
      const r = await fetch(`${hub.url}/v1/fs/projects${path}`, { method, headers: { authorization: `Bearer ${token(who)}` }, ...(body === undefined ? {} : { body }) })
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
      return r
    }
    await send("ada", "POST", "", JSON.stringify({ project: "ada/r", requestId: "r" }))
    for (const who of people.slice(1)) await send("ada", "PUT", `/ada/r/members/${who}`, JSON.stringify({ role: "contributor" }))
    const watched = async (name: string, work: () => Promise<unknown>, extra: object = {}) => {
      const memory = await hub.memory()
      const start = performance.now()
      await work()
      const ms = Math.round(performance.now() - start)
      report[name] = { ms, ...(await memory.stop()), ...extra }
      process.stdout.write(`${name.padEnd(36)} ${JSON.stringify(report[name])}\n`)
    }
    if (section === "workerd") {
      const megabytes = Number(option("mib", "8"))
      const objects = Number(option("objects", "2000"))
      const size = Math.floor((megabytes * 1024 * 1024) / objects) - 40
      const packs = Array.from({ length: 8 }, () => writePack(Array.from({ length: objects }, () => ({ kind: "blob" as const, bytes: randomBytes(size) }))) as Uint8Array<ArrayBuffer>)
      await watched("4 packs, one after another", async () => { for (const pack of packs.slice(0, 4)) await send("ada", "POST", "/ada/r/packs", pack) }, { packMiB: megabytes, objects })
      await watched("8 packs at once, from 4 people", () => Promise.all(packs.map((pack, n) => send(people[n % 4]!, "POST", "/ada/r/packs", pack))), { packMiB: megabytes, objects })
    } else if (section === "unpack") {
      // Uploads that make the Hub hold the most for the bytes they send. `body` travels; `bases`, `copied` and `folders` do not.
      const MiB = 1024 * 1024
      const megabytes = (name: string, fallback: string) => Math.floor(Number(option(name, fallback)) * MiB)
      const [body, bases, copied, folders] = [megabytes("body", "7"), megabytes("bases", "3"), megabytes("copied", "3"), megabytes("folders", "21")]
      const { deltaPack } = await import("../test/support/deltaPack.ts")
      const base = randomBytes(bases)
      await send("ada", "POST", "/ada/r/packs", writePack([{ kind: "blob", bytes: base }]) as Uint8Array<ArrayBuffer>)
      const deltas = Array.from({ length: 4 }, () => deltaPack({ base, copied, added: randomBytes(body) }) as Uint8Array<ArrayBuffer>)
      // Folders of about 16 KiB, the largest whose contents are kept beside their row.
      const trees = () => Array.from({ length: Math.floor(folders / 16_000) }, () => ({
        kind: "tree" as const,
        bytes: encodeTree(Array.from({ length: 484 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}`, mode: 0o100644, oid: randomBytes(20).toString("hex") })))
      }))
      const wide = Array.from({ length: 2 }, () => writePack(trees()) as Uint8Array<ArrayBuffer>)
      await watched("one pack of deltas", () => send("ada", "POST", "/ada/r/packs", deltas[0]!), { packBytes: deltas[0]!.byteLength })
      await watched("4 packs of deltas, from 4 people", () => Promise.all(deltas.map((pack, n) => send(people[n]!, "POST", "/ada/r/packs", pack))))
      await watched("one pack of folders", () => send("ada", "POST", "/ada/r/packs", wide[0]!), { packBytes: wide[0]!.byteLength })
      await watched("the same folders again", () => send("ada", "POST", "/ada/r/packs", wide[0]!))
      await watched("2 packs of folders, from 2 people", () => Promise.all(wide.map((pack, n) => send(people[n]!, "POST", "/ada/r/packs", pack))))
      const blobs = Array.from({ length: 4 }, () => ({ kind: "blob" as const, bytes: randomBytes(2 * MiB - 100) }))
      await send("ada", "POST", "/ada/r/packs", writePack(blobs) as Uint8Array<ArrayBuffer>)
      const batch = JSON.stringify({ oids: blobs.map((b) => hashObject("blob", b.bytes)) })
      await watched("8 batch reads of 8 MiB at once", () => Promise.all(Array.from({ length: 8 }, async () => (await send("ada", "POST", "/ada/r/blobs/batch", batch)).arrayBuffer())))
    } else {
      const size = Number(option("mib", "100")) * 1024 * 1024
      const oids: Array<string> = []
      const store = async (n: number) => {
        const { oid, reply } = await sendLarge(async (method, path, body) => {
          const r = await fetch(`${hub.url}/v1/fs${path}`, { method, headers: { authorization: `Bearer ${token(people[n % 4]!)}` }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }) })
          return { status: r.status, json: await r.json() }
        }, "ada/r", size, n)
        if (reply.status !== 200) throw new Error(`${reply.status}`)
        oids.push(oid)
      }
      const read = async (oid: string) => { for await (const _ of (await send("ada", "GET", `/ada/r/blobs/${oid}`)).body!) { /* discard */ } }
      const clone = () => new Promise<void>((resolve, reject) => {
        const to = mkdtempSync(join(directory, "clone-"))
        const child = spawn("git", ["clone", "-q", "--bare", `${hub.url.replace("http://", `http://x:${token("ada")}@`)}/v1/git/ada/r.git`, to], { env: { PATH: process.env["PATH"], HOME: to, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" } })
        child.on("close", (status) => (status === 0 ? resolve() : reject(new Error(`clone: ${status}`))))
      })
      await watched("store one", () => store(0))
      await watched("store 3 at once", () => Promise.all([1, 2, 3].map(store)))
      await watched("read one", () => read(oids[0]!))
      await watched("read 2 at once", () => Promise.all(oids.slice(0, 2).map(read)))
      await watched("read 4 at once", () => Promise.all(oids.map(read)))
      const tree = encodeTree(oids.map((oid, n) => ({ name: `f${n}`, mode: 0o100644, oid })))
      const commit = encodeCommit({ tree: hashObject("tree", tree), parents: [], name: "a", email: "a@b", atSec: 1, message: "m" })
      await send("ada", "POST", "/ada/r/packs", writePack([{ kind: "tree", bytes: tree }, { kind: "commit", bytes: commit }]) as Uint8Array<ArrayBuffer>)
      await send("ada", "POST", "/ada/r/branches/main/push", JSON.stringify({ expectedHead: null, head: hashObject("commit", commit) }))
      await watched("clone all 4", clone)
      await watched("3 clones at once", () => Promise.all([clone(), clone(), clone()]))
    }
    await hub.close()
  }
} finally {
  rmSync(directory, { recursive: true, force: true })
}
const out = option("json", "")
if (out !== "") writeFileSync(out, JSON.stringify(report, null, 2) + "\n")
