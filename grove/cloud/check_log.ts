/**
 * Run with `node --test grove/cloud/check_log.ts`. No network: every test goes through the real S3
 * adapter to an in-memory S3 that enforces conditional writes and payload digests.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  GitPushLog,
  PushLogError,
  type Bytes,
  type Cursor,
  type GitCache,
  type PackRef,
  type PushLogErrorCode,
  type PushLogLimits,
  type RefUpdate,
  type Snapshot,
} from "./log.ts"
import { S3Storage } from "./s3.ts"

const INDEX = "v1/demo/index.json"
const MAIN = "refs/heads/main"

interface Call {
  readonly method: string
  readonly key: string
  readonly headers: Headers
  /** Applies the request to the bucket, now or later. */
  readonly deliver: () => Response
}

const s3Error = (status: number, code: string): Response => new Response(`<Error><Code>${code}</Code></Error>`, { status })

class FakeS3 {
  readonly objects = new Map<string, { readonly body: Bytes; readonly etag: string }>()
  readonly calls: Array<Call> = []
  /** Stands between the client and the bucket. */
  intercept: ((call: Call) => Response | Promise<Response>) | null = null

  readonly fetch = async (request: Request): Promise<Response> => {
    const body = new Uint8Array(await request.arrayBuffer())
    const key = new URL(request.url).pathname.slice(1)
    const { method, headers } = request
    const call: Call = { method, key, headers, deliver: () => this.#apply(method, key, headers, body) }
    this.calls.push(call)
    return this.intercept === null ? call.deliver() : this.intercept(call)
  }

  write(key: string, body: Bytes): string {
    const etag = `"${createHash("md5").update(body).digest("hex")}"`
    this.objects.set(key, { body, etag })
    return etag
  }

  packs(): Array<string> {
    return [...this.objects.keys()].filter((key) => key.endsWith(".pack"))
  }

  #apply(method: string, key: string, headers: Headers, body: Bytes): Response {
    const stored = this.objects.get(key)
    if (method === "GET") {
      if (stored === undefined) return s3Error(404, "NoSuchKey")
      if (headers.get("if-none-match") === stored.etag) return new Response(null, { status: 304 })
      return new Response(stored.body, { headers: { etag: stored.etag, "content-length": String(stored.body.length) } })
    }
    assert.equal(method, "PUT")
    if (createHash("sha256").update(body).digest("hex") !== headers.get("x-amz-content-sha256")) {
      return s3Error(400, "XAmzContentSHA256Mismatch")
    }
    const ifMatch = headers.get("if-match")
    assert.ok(ifMatch !== null || headers.get("if-none-match") === "*", "every write is conditional")
    if (ifMatch !== null && stored === undefined) return s3Error(404, "NoSuchKey")
    if (ifMatch === null ? stored !== undefined : stored?.etag !== ifMatch) return s3Error(412, "PreconditionFailed")
    return new Response(null, { headers: { etag: this.write(key, body) } })
  }
}

const isIndexPut = (call: Call): boolean => call.method === "PUT" && call.key === INDEX
const isPackPut = (call: Call): boolean => call.method === "PUT" && call.key.endsWith(".pack")

const storageOn = (s3: FakeS3): S3Storage =>
  new S3Storage({ bucket: "test-bucket", region: "us-east-1", accessKeyId: "test-id", secretAccessKey: "test-key", fetch: s3.fetch })

/** A separate server: it shares nothing with other logs except the bucket. */
const openLog = (s3: FakeS3, limits: Partial<PushLogLimits> = {}): GitPushLog =>
  new GitPushLog(storageOn(s3), "demo", { backoffMs: 0, ...limits })

async function newProject(limits: Partial<PushLogLimits> = {}): Promise<{ s3: FakeS3; log: GitPushLog }> {
  const s3 = new FakeS3()
  const log = openLog(s3, limits)
  await log.create()
  return { s3, log }
}

const oid = (n: number): string => n.toString(16).padStart(40, "0")
const change = (ref: string, old: number | null, next: number | null): RefUpdate => ({
  ref,
  old: old === null ? null : oid(old),
  new: next === null ? null : oid(next),
})

/** Passes the log's structural checks. Only the Git test needs real objects. */
function fakePack(seed: string): Bytes {
  const head = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.from(seed)])
  return new Uint8Array(Buffer.concat([head, createHash("sha1").update(head).digest()]))
}

class MemoryCache implements GitCache {
  cursor: Cursor | null = null
  refs: ReadonlyMap<string, string> = new Map()
  readonly packs: Array<string> = []

  async ingest(pack: PackRef, load: () => Promise<Bytes>): Promise<void> {
    assert.equal((await load()).length, pack.size)
    this.packs.push(pack.sha256)
  }

  async publish(snapshot: Snapshot): Promise<void> {
    this.refs = snapshot.refs
    this.cursor = { etag: snapshot.etag, seq: snapshot.seq, operation: snapshot.operation }
  }
}

const fails = (promise: Promise<unknown>, code: PushLogErrorCode): Promise<void> =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof PushLogError, String(error))
    assert.equal(error.code, code, error.message)
    return true
  })

test("another server sees an acknowledged push at once, and an unchanged index loads nothing again", async () => {
  const { s3, log } = await newProject()
  const cache = new MemoryCache()
  await openLog(s3).hydrate(cache)
  assert.equal(cache.refs.size, 0)

  const first = await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") })
  assert.deepEqual([first.seq, first.replayed], [1, false])
  await openLog(s3).hydrate(cache)
  assert.deepEqual([...cache.refs], [[MAIN, oid(1)]])

  await log.push({ operation: "op-2", updates: [change(MAIN, 1, 2), change("refs/tags/v1", null, 2)], pack: fakePack("two") })
  await openLog(s3).hydrate(cache)
  assert.deepEqual([...cache.refs].sort(), [[MAIN, oid(2)], ["refs/tags/v1", oid(2)]])
  assert.equal(cache.packs.length, 2)

  const before = s3.calls.length
  await openLog(s3).hydrate(cache)
  assert.equal(s3.calls.length, before + 1)
  assert.equal(cache.packs.length, 2)
})

test("a pack whose writer dies before publication stays invisible, and a retry publishes it once", async () => {
  const { s3, log } = await newProject()
  const push = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") }
  s3.intercept = (call) => {
    if (isIndexPut(call)) throw new TypeError("connection lost")
    return call.deliver()
  }
  await fails(log.push(push), "unknown-outcome")
  assert.equal(s3.packs().length, 1)
  assert.equal((await openLog(s3).read()).seq, 0)

  s3.intercept = null
  const retried = await openLog(s3).push(push)
  assert.deepEqual([retried.seq, retried.replayed], [1, false])
  assert.equal(s3.packs().length, 1)
})

test("a failed pack upload never reaches the index", async () => {
  const { s3, log } = await newProject()
  s3.calls.length = 0
  s3.intercept = (call) => (isPackPut(call) ? s3Error(503, "SlowDown") : call.deliver())
  await fails(log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") }), "unavailable")
  assert.equal(s3.calls.some(isIndexPut), false)
})

test("a lost pack acknowledgement does not stop the push", async () => {
  const { s3, log } = await newProject()
  let lost = false
  s3.intercept = (call) => {
    const response = call.deliver()
    if (!isPackPut(call) || lost) return response
    lost = true
    throw new TypeError("connection lost")
  }
  assert.equal((await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") })).seq, 1)
  assert.equal(lost, true)
})

test("a lost index acknowledgement succeeds without publishing twice", async () => {
  const { s3, log } = await newProject()
  let writes = 0
  s3.intercept = (call) => {
    const response = call.deliver()
    if (isIndexPut(call) && ++writes === 1) throw new TypeError("connection lost")
    return response
  }
  const push = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") }
  const result = await log.push(push)
  assert.deepEqual([result.seq, writes], [1, 1])

  // Later pushes do not change what a replay answers.
  await log.push({ operation: "op-2", updates: [change(MAIN, 1, 2)], pack: null })
  const replay = await openLog(s3).push(push)
  assert.deepEqual([replay.seq, replay.replayed, replay.entry], [1, true, result.entry])
  assert.equal(replay.snapshot.seq, 2)
})

test("an index write that lands late never publishes twice, before or after the retry", async () => {
  for (const landsBeforeRetry of [true, false]) {
    const { s3, log } = await newProject()
    let held: Call | null = null
    s3.intercept = (call) => {
      if (!isIndexPut(call)) return call.deliver()
      if (held === null) {
        held = call
        throw new TypeError("timed out")
      }
      if (landsBeforeRetry) assert.equal(held.deliver().status, 200)
      return call.deliver()
    }
    const result = await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: null })
    assert.deepEqual([result.seq, result.replayed], [1, landsBeforeRetry])
    assert.equal((held as Call | null)?.deliver().status, 412)
    assert.equal((await openLog(s3).read()).seq, 1)
  }
})

test("an unknown write followed by unreadable storage reports an unknown outcome, not a failure", async () => {
  const { s3, log } = await newProject()
  let published = false
  s3.intercept = (call) => {
    if (published) return s3Error(503, "SlowDown")
    const response = call.deliver()
    if (!isIndexPut(call)) return response
    published = true
    return s3Error(500, "InternalError")
  }
  const push = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: null }
  await fails(log.push(push), "unknown-outcome")
  s3.intercept = null
  assert.equal((await log.push(push)).replayed, true)
})

/** Holds index writes until two pushes have read the same index. */
function raceTwoWriters(s3: FakeS3): void {
  let arrived = 0
  let release = (): void => undefined
  const both = new Promise<void>((resolve) => (release = resolve))
  s3.intercept = async (call) => {
    if (isIndexPut(call)) {
      if (++arrived === 2) release()
      await both
    }
    return call.deliver()
  }
}

test("of two pushes from the same old ref, one wins", async () => {
  const { s3, log } = await newProject()
  raceTwoWriters(s3)
  const results = await Promise.allSettled([
    log.push({ operation: "op-a", updates: [change(MAIN, null, 1)], pack: fakePack("a") }),
    openLog(s3).push({ operation: "op-b", updates: [change(MAIN, null, 2)], pack: fakePack("b") }),
  ])
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"])
  const lost = results.find((result) => result.status === "rejected")
  assert.equal((lost?.reason as PushLogError).code, "ref-conflict")
  assert.equal((await log.read()).seq, 1)
})

test("racing pushes to different refs both publish, in one order", async () => {
  const { s3, log } = await newProject()
  raceTwoWriters(s3)
  const results = await Promise.all([
    log.push({ operation: "op-a", updates: [change("refs/heads/a", null, 1)], pack: null }),
    openLog(s3).push({ operation: "op-b", updates: [change("refs/heads/b", null, 2)], pack: null }),
  ])
  assert.deepEqual(results.map((result) => result.seq).sort(), [1, 2])
  assert.equal((await log.read()).refs.size, 2)
})

test("racing retries of one operation publish it once", async () => {
  const { s3, log } = await newProject()
  raceTwoWriters(s3)
  const push = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: fakePack("one") }
  const results = await Promise.all([log.push(push), openLog(s3).push(push)])
  assert.deepEqual(results.map((result) => result.seq), [1, 1])
  assert.equal((await log.read()).seq, 1)
})

test("a transaction with one stale ref changes nothing", async () => {
  const { log } = await newProject()
  await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: null })
  const stale = [change("refs/heads/new", null, 2), change(MAIN, 9, 2)]
  await fails(log.push({ operation: "op-2", updates: stale, pack: null }), "ref-conflict")
  assert.deepEqual([...(await log.read()).refs], [[MAIN, oid(1)]])
})

test("an operation ID cannot name two pushes, and update order does not matter", async () => {
  const { log } = await newProject()
  const updates = [change("refs/heads/a", null, 1), change("refs/heads/b", null, 1)]
  await log.push({ operation: "op-1", updates, pack: fakePack("one") })
  assert.equal((await log.push({ operation: "op-1", updates: updates.toReversed(), pack: fakePack("one") })).replayed, true)
  await fails(log.push({ operation: "op-1", updates, pack: fakePack("two") }), "operation-conflict")
  await fails(log.push({ operation: "op-1", updates: [change("refs/heads/a", 1, 2)], pack: null }), "operation-conflict")
})

test("a ref cannot sit inside another, unless the same push removes the other", async () => {
  const { log } = await newProject()
  await log.push({ operation: "op-1", updates: [change("refs/heads/a", null, 1)], pack: null })
  await fails(log.push({ operation: "op-2", updates: [change("refs/heads/a/b", null, 1)], pack: null }), "ref-conflict")
  const swap = [change("refs/heads/a", 1, null), change("refs/heads/a/b", null, 1)]
  const { snapshot } = await log.push({ operation: "op-3", updates: swap, pack: null })
  assert.deepEqual([...snapshot.refs.keys()], ["refs/heads/a/b"])
})

test("invalid requests are refused before any storage call", async () => {
  const { s3, log } = await newProject({ packBytes: 64 })
  s3.calls.length = 0
  const refused = (updates: ReadonlyArray<RefUpdate>, pack: Bytes | null = null, operation = "op"): Promise<void> =>
    fails(log.push({ operation, updates, pack }), "invalid")

  const names = [
    "main", "HEAD", "refs/heads", "refs/heads/", "refs/notes/x", "refs/heads//x", "refs/heads/x/", "refs/heads/../x",
    "refs/heads/.x", "refs/heads/x.lock", "refs/heads/x.lock/y", "refs/heads/x.", "refs/heads/a..b", "refs/heads/a b",
    "refs/heads/a\nb", "refs/heads/a\0b", "refs/heads/a~1", "refs/heads/a^", "refs/heads/a:b", "refs/heads/a?",
    "refs/heads/a*", "refs/heads/a[b", "refs/heads/a\\b", "refs/heads/@{x", "refs/heads/\ud800", `refs/heads/${"x".repeat(251)}`,
  ]
  for (const name of names) await refused([change(name, null, 1)])
  await refused([])
  await refused([change(MAIN, null, 1), change(MAIN, null, 2)])
  await refused([change(MAIN, 1, 1)])
  await refused([change(MAIN, null, 0)])
  await refused([{ ref: MAIN, old: null, new: "ABC" }])
  for (const operation of ["", "../x", "a/b", "x".repeat(129)]) await refused([change(MAIN, null, 1)], null, operation)

  const damaged = fakePack("one")
  damaged[13] = damaged[13]! ^ 1
  const empty = fakePack("one")
  empty[11] = 0
  for (const pack of [damaged, empty, new Uint8Array(40), new Uint8Array(3), fakePack("x".repeat(64))]) {
    await refused([change(MAIN, null, 1)], pack)
  }
  assert.equal(s3.calls.length, 0)

  for (const project of ["", "..", "a/b", "A", "x".repeat(65)]) {
    assert.throws(() => new GitPushLog(storageOn(s3), project), { code: "invalid" })
  }
})

test("a full log refuses new pushes before uploading, and still answers replays", async () => {
  const { s3, log } = await newProject({ entries: 1 })
  const first = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: null }
  await log.push(first)
  await fails(log.push({ operation: "op-2", updates: [change(MAIN, 1, 2)], pack: fakePack("two") }), "full")
  assert.equal(s3.packs().length, 0)
  assert.equal((await log.push(first)).replayed, true)
})

test("a cache keeps its old state when the index or a pack cannot be verified", async () => {
  const { s3, log } = await newProject()
  const cache = new MemoryCache()
  await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: null })
  await log.hydrate(cache)
  const applied = cache.cursor
  await log.push({ operation: "op-2", updates: [change(MAIN, 1, 2)], pack: fakePack("two") })

  s3.intercept = (call) => (call.key === INDEX ? s3Error(503, "SlowDown") : call.deliver())
  await fails(log.hydrate(cache), "unavailable")
  s3.intercept = (call) => (call.key === INDEX ? call.deliver() : s3Error(503, "SlowDown"))
  await fails(log.hydrate(cache), "unavailable")
  s3.intercept = null

  const key = s3.packs()[0]!
  const good = s3.objects.get(key)!
  const bad = good.body.slice()
  bad[13] = bad[13]! ^ 1
  s3.write(key, bad)
  await fails(log.hydrate(cache), "corrupt")
  s3.objects.delete(key)
  await fails(log.hydrate(cache), "corrupt")
  assert.deepEqual([cache.cursor, cache.refs.get(MAIN)], [applied, oid(1)])

  s3.write(key, good.body)
  await log.hydrate(cache)
  assert.equal(cache.refs.get(MAIN), oid(2))
})

test("a damaged pack already in the bucket blocks the push that needs it", async () => {
  const { s3, log } = await newProject()
  const pack = fakePack("one")
  s3.write(`v1/demo/packs/${createHash("sha256").update(pack).digest("hex")}.pack`, new Uint8Array(pack.length))
  await fails(log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack }), "corrupt")
  assert.equal((await log.read()).seq, 0)
})

test("a missing, damaged, foreign or rewritten index is an error, never an empty repository", async () => {
  const { s3, log } = await newProject()
  const empty = s3.objects.get(INDEX)!.body
  const cache = new MemoryCache()
  await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: null })
  await log.hydrate(cache)

  s3.write(INDEX, empty)
  await fails(log.hydrate(cache), "corrupt")

  const entry = { operation: "op-1", updates: [change(MAIN, null, 1)], pack: null }
  const damaged = [
    "{",
    JSON.stringify({ format: 2, project: "demo", entries: [] }),
    JSON.stringify({ format: 1, project: "other", entries: [] }),
    JSON.stringify({ format: 1, project: "demo", entries: [entry, entry] }),
    JSON.stringify({ format: 1, project: "demo", entries: [{ ...entry, updates: [change(MAIN, 5, 6)] }] }),
  ]
  for (const text of damaged) {
    s3.write(INDEX, new TextEncoder().encode(text))
    await fails(log.read(), "corrupt")
  }

  s3.objects.delete(INDEX)
  await fails(log.read(), "missing")
  await fails(log.push({ operation: "op-2", updates: [change(MAIN, 1, 2)], pack: null }), "missing")
})

test("create keeps an existing log and survives a lost acknowledgement", async () => {
  const s3 = new FakeS3()
  const log = openLog(s3)
  let lost = false
  s3.intercept = (call) => {
    const response = call.deliver()
    if (lost) return response
    lost = true
    throw new TypeError("connection lost")
  }
  assert.equal((await log.create()).seq, 0)
  await log.push({ operation: "op-1", updates: [change(MAIN, null, 1)], pack: null })
  assert.equal((await openLog(s3).create()).seq, 1)
})

test("the S3 adapter signs its conditions and sends each write once", async () => {
  const s3 = new FakeS3()
  const storage = storageOn(s3)
  const body = new TextEncoder().encode("hello")
  const sha256 = createHash("sha256").update(body).digest("hex")
  const written = await storage.put("v1/x", body, sha256, null)
  assert.equal(written.status, "written")
  const etag = written.status === "written" ? written.etag : ""
  assert.equal((await storage.put("v1/x", body, sha256, etag)).status, "written")
  const authorization = s3.calls[1]!.headers.get("authorization") ?? ""
  assert.match(authorization, /^AWS4-HMAC-SHA256 Credential=test-id\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=[^,]*\bif-match\b/)
  assert.equal(authorization.includes("test-key"), false)

  assert.equal((await storage.put("v1/x", body, sha256, null)).status, "conflict")
  assert.equal((await storage.get("v1/x", 5, etag)).status, "unchanged")
  await fails(storage.get("v1/x", 4), "unavailable")
  await fails(storage.get("v1/../x", 5), "invalid")

  const answer = async (response: Response): Promise<string> => {
    s3.calls.length = 0
    s3.intercept = () => response
    const { status } = await storage.put("v1/x", body, sha256, null)
    assert.equal(s3.calls.length, 1)
    return status
  }
  assert.equal(await answer(s3Error(409, "ConditionalRequestConflict")), "conflict")
  assert.equal(await answer(s3Error(503, "SlowDown")), "unknown")
  assert.equal(await answer(new Response(null, { headers: { etag: 'W/"x"' } })), "unknown")
  await fails(answer(s3Error(403, "AccessDenied")), "unavailable")
  await fails(answer(new Response(null, { status: 307, headers: { location: "https://example.com/" } })), "unavailable")

  s3.intercept = () => s3Error(404, "NoSuchBucket")
  await fails(storage.get("v1/x", 5), "unavailable")
})

test("stock Git rebuilds refs, commits and files from the bucket alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "push-log-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // Fixture repositories only, in a temporary directory and cut off from the user's Git settings.
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  }
  const git = (cwd: string, args: ReadonlyArray<string>, input: string | Uint8Array = ""): Buffer =>
    execFileSync("git", args, { cwd, env, input, stdio: ["pipe", "pipe", "pipe"] })
  const text = (cwd: string, ...args: ReadonlyArray<string>): string => git(cwd, args).toString().trim()

  class BareCache implements GitCache {
    cursor: Cursor | null = null
    readonly path: string
    constructor(name: string) {
      this.path = join(root, name)
      mkdirSync(this.path)
      git(this.path, ["init", "-q", "--bare", "-b", "main"])
    }
    async ingest(_pack: PackRef, load: () => Promise<Bytes>): Promise<void> {
      git(this.path, ["index-pack", "--stdin", "--fix-thin"], await load())
    }
    async publish(snapshot: Snapshot): Promise<void> {
      const gone = this.refs().filter((ref) => !snapshot.refs.has(ref)).map((ref) => `delete ${ref}\n`)
      const kept = [...snapshot.refs].map(([ref, id]) => `update ${ref} ${id}\n`)
      git(this.path, ["update-ref", "--stdin"], [...gone, ...kept].join(""))
      this.cursor = snapshot
    }
    refs(): Array<string> {
      return text(this.path, "for-each-ref", "--format=%(refname)").split("\n").filter((ref) => ref !== "")
    }
  }

  const source = join(root, "source")
  mkdirSync(source)
  git(source, ["init", "-q", "-b", "main"])
  const lines = Array.from({ length: 2_000 }, (_, i) => `line ${i} ${createHash("sha1").update(String(i)).digest("hex")}`)
  const commit = (message: string): string => {
    writeFileSync(join(source, "file.txt"), lines.join("\n"))
    git(source, ["add", "file.txt"])
    git(source, ["commit", "-q", "-m", message])
    return text(source, "rev-parse", "HEAD")
  }
  const pack = (revisions: string): Bytes =>
    new Uint8Array(git(source, ["pack-objects", "-q", "--thin", "--stdout", "--revs"], revisions))

  const { s3, log } = await newProject()
  const c1 = commit("one")
  await log.push({
    operation: "op-1",
    updates: [{ ref: MAIN, old: null, new: c1 }, { ref: "refs/heads/old", old: null, new: c1 }],
    pack: pack(`${c1}\n`),
  })
  const behind = new BareCache("behind.git")
  await openLog(s3).hydrate(behind)
  assert.deepEqual(behind.refs(), [MAIN, "refs/heads/old"])

  lines.push("the end")
  const c2 = commit("two")
  const thin = pack(`${c2}\n^${c1}\n`)
  const alone = new BareCache("alone.git")
  assert.throws(() => git(alone.path, ["index-pack", "--stdin"], thin), "the second pack needs the first")
  await log.push({ operation: "op-2", updates: [{ ref: MAIN, old: c1, new: c2 }], pack: thin })

  git(source, ["tag", "-a", "v1", "-m", "v1"])
  const tag = text(source, "rev-parse", "refs/tags/v1")
  await log.push({
    operation: "op-3",
    updates: [{ ref: "refs/tags/v1", old: null, new: tag }, { ref: "refs/heads/old", old: c1, new: null }],
    pack: pack(`${tag}\n^${c2}\n`),
  })

  const fresh = new BareCache("fresh.git")
  for (const cache of [behind, fresh]) {
    await openLog(s3).hydrate(cache)
    assert.deepEqual(cache.refs(), [MAIN, "refs/tags/v1"])
    assert.equal(text(cache.path, "rev-parse", MAIN), c2)
    assert.equal(text(cache.path, "rev-parse", "refs/tags/v1"), tag)
    git(cache.path, ["fsck", "--full", "--strict"])
  }
  git(root, ["clone", "-q", fresh.path, "clone"])
  assert.equal(readFileSync(join(root, "clone", "file.txt"), "utf8"), lines.join("\n"))
})

// This oracle stores the visible heads and a count. It neither reads the
// serialized index nor calls the production update or replay helpers.
test("seeded push histories agree with a ref map across cold starts and lost acknowledgements", async () => {
  const seed = Number(process.env.GROVE_LOG_SEED ?? 0x47525645)
  assert.ok(Number.isSafeInteger(seed))
  let state = seed >>> 0
  const sample = (count: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * count)
  }
  const { s3 } = await newProject()
  const heads = new Map<string, number>()
  let published = 0
  let cache = new MemoryCache()
  const modes = ["advance", "delete", "stale", "lost", "outage", "replay"] as const
  const counts = new Map<string, number>()
  for (let step = 1; step <= 72; step++) {
    const mode = modes[step % modes.length]!
    const ref = "refs/heads/test-" + sample(5)
    const prior = heads.get(ref) ?? null
    const next = mode === "delete" && prior !== null ? null : step
    const old = mode === "stale" ? 1000 + step : prior
    const request = {
      operation: "publish-" + step,
      updates: [change(ref, old, next)],
      pack: next === null ? null : fakePack("payload-" + sample(8))
    }
    const context = "seed=" + seed + " step=" + step + " mode=" + mode
    try {
      const writer = openLog(s3, { attempts: 1 })
      s3.intercept = (call) => {
        if (isIndexPut(call) && mode === "outage") throw new TypeError("connection interrupted")
        const reply = call.deliver()
        if (isIndexPut(call) && mode === "lost") throw new TypeError("response lost")
        return reply
      }
      if (mode === "stale") {
        await fails(writer.push(request), "ref-conflict")
      } else {
        if (mode === "outage" || mode === "lost") {
          await fails(writer.push(request), "unknown-outcome")
          s3.intercept = null
          const observed = await openLog(s3).read()
          assert.equal(observed.seq, published + Number(mode === "lost"))
          const retry = await openLog(s3).push(request)
          assert.equal(retry.replayed, mode === "lost")
        } else {
          assert.equal((await writer.push(request)).replayed, false)
        }
        published++
        if (next === null) heads.delete(ref)
        else heads.set(ref, next)
        if (mode === "replay") {
          const repeat = await openLog(s3).push(request)
          assert.equal(repeat.seq, published)
          assert.ok(repeat.replayed)
        }
      }
      counts.set(mode, (counts.get(mode) ?? 0) + 1)
      // Occasionally let one reader lag across several publications.
      if (step % 7 === 0) continue
      if (step % 13 === 0) cache = new MemoryCache()
      const cursor = await openLog(s3).hydrate(cache)
      assert.equal(cursor.seq, published)
      assert.deepEqual(cache.refs, new Map([...heads].map(([name, value]) => [name, oid(value)])))
    } catch (cause) {
      throw new Error(context, { cause })
    } finally {
      s3.intercept = null
      s3.calls.length = 0
    }
  }
  for (const mode of modes) assert.equal(counts.get(mode), 12)
})

// The Lean model fixes the expected durable history after *each* event.
// Both clients throw away their connections before either index PUT arrives.
test("every ordering of two delayed publications, drops and fresh retries matches Lean", async () => {
  const rows = readFileSync(join(import.meta.dirname, "publication_cases.txt"), "utf8").trim().split("\n")
  assert.equal(rows.length, 96)
  assert.equal(new Set(rows.map(row => row.split(" ")[0])).size, 96)
  const request = (id: string) => ({
    operation: "writer-" + id,
    updates: ["left", "right"].map(side => change(`refs/heads/${side}-${id}`, null, Number(id))),
    pack: fakePack("writer-" + id),
  })
  for (const row of rows) {
    const [order, ...states] = row.split(" ")
    assert.ok(order && order.length === 4 && states.length === 4, row)
    const { s3 } = await newProject()
    const delayed = new Map<string, Call>()
    for (const id of ["1", "2"]) {
      s3.intercept = call => {
        if (!isIndexPut(call)) return call.deliver()
        delayed.set(id, call)
        throw new TypeError("request still in flight")
      }
      await fails(openLog(s3, { attempts: 1 }).push(request(id)), "unknown-outcome")
    }
    s3.intercept = null
    assert.equal(delayed.size, 2)
    assert.equal(s3.packs().length, 2)
    const cache = new MemoryCache()
    assert.equal((await openLog(s3).hydrate(cache)).seq, 0)
    assert.deepEqual(cache.packs, [])
    let prior = ""
    for (const [step, action] of [...order].entries()) {
      const expected = states[step]!.slice(1)
      const context: string = `${order} after ${step + 1} (${action})`
      const id = action.toLowerCase() === "a" ? "1" : "2"
      if (action === "A" || action === "B") {
        const result = delayed.get(id)!.deliver()
        assert.equal(result.status, prior.length === 0 ? 200 : 412, context)
      } else if (action === "a" || action === "b") {
        const result = await openLog(s3).push(request(id))
        assert.equal(result.replayed, prior.includes(id), context)
        assert.equal(result.seq, expected.indexOf(id) + 1, context)
      } else {
        assert.ok(action === "x" || action === "y")
      }
      const snapshot = await openLog(s3).read()
      assert.deepEqual(snapshot.entries.map(e => e.operation), [...expected].map(i => "writer-" + i), context)
      const refs = new Map([...expected].flatMap(i => request(i).updates.map(u => [u.ref, u.new!] as const)))
      assert.deepEqual(snapshot.refs, refs, context)
      const cursor = await openLog(s3).hydrate(cache)
      assert.equal(cursor.seq, expected.length, context)
      assert.deepEqual(cache.refs, refs, context)
      assert.deepEqual(cache.packs, snapshot.entries.map(e => e.pack!.sha256), context)
      prior = expected
    }
    assert.equal(prior.length, 2, row)
  }
})

test("hydration fetches exactly the missing suffix and never publishes a partial replay", async () => {
  const { s3, log } = await newProject()
  const cache = new MemoryCache()
  async function append(i: number) {
    await log.push({ operation: "pack-" + i, updates: [change(MAIN, i === 1 ? null : i - 1, i)], pack: fakePack(String(i)) })
  }
  async function measure(missing: number, seq: number) {
    s3.calls.length = 0
    const cursor = await openLog(s3).hydrate(cache)
    assert.equal(cursor.seq, seq)
    assert.equal(cache.refs.get(MAIN), oid(seq))
    assert.equal(s3.calls.length, 1 + missing)
    assert.ok(s3.calls.every(call => call.method === "GET"))
    assert.equal(s3.calls[0]!.key, INDEX)
    assert.equal(new Set(s3.calls.slice(1).map(call => call.key)).size, missing)
  }
  for (let i = 1; i <= 64; i++) await append(i)
  await measure(64, 64)
  await measure(0, 64)
  await append(65)
  await measure(1, 65)
  for (let i = 66; i <= 69; i++) await append(i)
  for (let fail = 1; fail <= 4; fail++) {
    let reads = 0
    s3.intercept = call => {
      if (call.key.endsWith(".pack") && ++reads === fail) throw new TypeError("offline")
      return call.deliver()
    }
    await fails(openLog(s3).hydrate(cache), "unavailable")
    assert.equal(reads, fail)
    assert.equal(cache.cursor?.seq, 65)
    assert.deepEqual(cache.refs, new Map([[MAIN, oid(65)]]))
  }
  s3.intercept = null
  await measure(4, 69)
  await measure(0, 69)
})
