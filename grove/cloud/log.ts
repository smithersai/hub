/**
 * The durable, ordered record of Git pushes for one project. See docs/s3-push-log.md.
 *
 *   v1/<project>/index.json            one mutable object, replaced only by compare-and-swap
 *   v1/<project>/packs/<sha256>.pack   immutable, named by content
 *
 * Replacing the index is the only publication point. A pack no index entry names is invisible.
 * Every push adds an entry, so no two index bodies are equal and an ETag never comes back.
 *
 * Constraints:
 * - Not a trust boundary. The caller has authorized the push, checked branch policy and validated
 *   the pack and its reachability. Never expose this class as a route.
 * - SHA-1 repositories. Only `refs/heads/` and `refs/tags/`. HEAD is not recorded.
 * - No compaction or purge yet. At `entries` pushes or 8 MiB of index, pushes fail with `full`.
 *   Unpublished packs stay in the bucket. Nothing here deletes an object.
 * - A pack is held in memory whole, and twice while it is read back.
 */

export type Bytes = Uint8Array<ArrayBuffer>

export type PushLogErrorCode =
  | "invalid" // The request can never succeed as written.
  | "ref-conflict" // A ref is not at the expected old object. Nothing was published.
  | "operation-conflict" // The operation ID already names a different push.
  | "full" // The log is at its limit. Nothing was published.
  | "missing" // The project has no log.
  | "corrupt" // Stored data fails its checks. Needs a person.
  | "unavailable" // Temporary. Nothing was published by this call.
  | "unknown-outcome" // The push may be published. Retry with the same operation ID.

export class PushLogError extends Error {
  readonly code: PushLogErrorCode
  constructor(code: PushLogErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "PushLogError"
    this.code = code
  }
}

export type GetResult =
  | { readonly status: "found"; readonly body: Bytes; readonly etag: string }
  | { readonly status: "unchanged" }
  | { readonly status: "missing" }

export type PutResult =
  | { readonly status: "written"; readonly etag: string }
  /** The condition did not hold. This request wrote nothing and never will. */
  | { readonly status: "conflict" }
  /** The request may have been applied, or may still be. */
  | { readonly status: "unknown"; readonly cause: unknown }

/**
 * Strongly consistent single-key storage with conditional writes. Implementations throw
 * `PushLogError("unavailable")` for a failed read or a write that was certainly refused, and must
 * not retry a write themselves.
 */
export interface LogStorage {
  get(key: string, maxBytes: number, ifNoneMatch?: string): Promise<GetResult>
  /** `sha256` is the hex digest the stored bytes must have. Null `ifMatch` means the key must be absent. */
  put(key: string, body: Bytes, sha256: string, ifMatch: string | null): Promise<PutResult>
}

/** `null` means the ref does not exist: null `old` creates, null `new` deletes. */
export interface RefUpdate {
  readonly ref: string
  readonly old: string | null
  readonly new: string | null
}

export interface PackRef {
  readonly sha256: string
  readonly size: number
}

export interface Entry {
  readonly operation: string
  readonly updates: ReadonlyArray<RefUpdate>
  readonly pack: PackRef | null
}

/** What a cache stores durably beside its refs to say which state it holds. */
export interface Cursor {
  readonly etag: string
  readonly seq: number
  readonly operation: string | null
}

/** One verified index. Entry `n` of the log is `entries[n - 1]`, and `seq` is the last one. */
export interface Snapshot extends Cursor {
  readonly refs: ReadonlyMap<string, string>
  readonly entries: ReadonlyArray<Entry>
}

export interface PushRequest {
  /** Chosen by the caller, unique per push, and reused for every retry of that push. */
  readonly operation: string
  readonly updates: ReadonlyArray<RefUpdate>
  /** A validated pack, thin or not. Null when the push brings no objects. Do not modify it until the push settles. */
  readonly pack: Bytes | null
}

export interface PushResult {
  readonly seq: number
  readonly entry: Entry
  /** True when the log already held this operation. */
  readonly replayed: boolean
  readonly snapshot: Snapshot
}

/** One project's local Git repository. The owner runs one `hydrate` at a time per cache. */
export interface GitCache {
  /** Null for an empty cache. */
  readonly cursor: Cursor | null
  /**
   * Adds objects without exposing them. Called in log order, because a thin pack needs the packs
   * before it (`git index-pack --stdin --fix-thin`). May repeat after a failure. Skip `load` only
   * if this exact pack is already on disk.
   */
  ingest(pack: PackRef, load: () => Promise<Bytes>): Promise<void>
  /** Makes the refs exactly `snapshot.refs` and stores its cursor, atomically with respect to readers. */
  publish(snapshot: Snapshot): Promise<void>
}

export interface PushLogLimits {
  readonly entries: number
  readonly packBytes: number
  readonly attempts: number
  readonly backoffMs: number
}

const FORMAT = 1
const MAX_INDEX_BYTES = 8 * 1024 * 1024
const MAX_PACK_BYTES = 64 * 1024 * 1024
const MAX_UPDATES = 256
const MAX_REF_BYTES = 512
const MAX_REF_PART_BYTES = 250 // Leaves room for `.lock` in a 255-byte file name.
const DEFAULTS: PushLogLimits = { entries: 10_000, packBytes: 32 * 1024 * 1024, attempts: 5, backoffMs: 50 }

const PROJECT = /^[a-z0-9][a-z0-9_-]{0,63}$/
const OPERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const OID = /^(?!0{40})[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
/** What `git check-ref-format` refuses inside a name, and lone surrogates, which UTF-8 cannot carry. */
const REF_REFUSED = /[\u0000-\u0020\u007f~^:?*[\\\p{Cs}]|\.\.|@\{/u

const encoder = new TextEncoder()
const invalid = (message: string): PushLogError => new PushLogError("invalid", message)

async function hexDigest(algorithm: "SHA-1" | "SHA-256", bytes: Bytes): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} is not an object`)
  return value as Record<string, unknown>
}

function checkRef(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_REF_BYTES || encoder.encode(value).length > MAX_REF_BYTES) {
    throw invalid("ref name is not a string of a supported length")
  }
  const parts = value.split("/")
  const badPart = (part: string): boolean =>
    part === "" || part.startsWith(".") || part.endsWith(".lock") || encoder.encode(part).length > MAX_REF_PART_BYTES
  if (!/^refs\/(heads|tags)\/./.test(value) || REF_REFUSED.test(value) || value.endsWith(".") || parts.some(badPart)) {
    throw invalid(`invalid ref name ${JSON.stringify(value)}`)
  }
  return value
}

function checkOid(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !OID.test(value)) throw invalid("object ID is not 40 lowercase hex digits, or is zero")
  return value
}

function checkOperation(value: unknown): string {
  if (typeof value !== "string" || !OPERATION.test(value)) throw invalid("invalid operation ID")
  return value
}

/** A sorted copy, so equal transactions compare equal however the caller ordered them. */
function checkUpdates(value: unknown): ReadonlyArray<RefUpdate> {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_UPDATES) {
    throw invalid(`a push changes 1 to ${MAX_UPDATES} refs`)
  }
  const updates = value.map((item: unknown): RefUpdate => {
    const fields = asRecord(item, "ref update")
    const update = { ref: checkRef(fields["ref"]), old: checkOid(fields["old"]), new: checkOid(fields["new"]) }
    if (update.old === update.new) throw invalid(`${update.ref} does not change`)
    return update
  })
  updates.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
  if (updates.some((update, i) => update.ref === updates[i - 1]?.ref)) throw invalid("a push names a ref twice")
  return updates
}

function checkPackRef(value: unknown): PackRef | null {
  if (value === null) return null
  const { sha256, size } = asRecord(value, "pack")
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw invalid("invalid pack digest")
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_PACK_BYTES) throw invalid("invalid pack size")
  return { sha256, size }
}

/** Catches damage between the validator and here. It does not replace the validator. */
async function describePack(pack: Bytes, limit: number): Promise<PackRef> {
  if (!(pack instanceof Uint8Array) || pack.length < 32 || pack.length > limit) throw invalid(`a pack has 32 to ${limit} bytes`)
  const header = new DataView(pack.buffer, pack.byteOffset, 12)
  if (header.getUint32(0) !== 0x5041434b || header.getUint32(4) !== 2) throw invalid("not a version 2 Git pack")
  if (header.getUint32(8) === 0) throw invalid("the pack is empty; pass null instead")
  const trailer = Array.from(pack.subarray(-20), (byte) => byte.toString(16).padStart(2, "0")).join("")
  if ((await hexDigest("SHA-1", pack.subarray(0, -20))) !== trailer) throw invalid("the pack does not match its checksum")
  return { sha256: await hexDigest("SHA-256", pack), size: pack.length }
}

function applyUpdates(refs: Map<string, string>, updates: ReadonlyArray<RefUpdate>): void {
  for (const { ref, old } of updates) {
    const current = refs.get(ref) ?? null
    if (current !== old) {
      throw new PushLogError("ref-conflict", `${ref} is at ${current ?? "nothing"}, but the push expects ${old ?? "nothing"}`)
    }
  }
  for (const update of updates) {
    if (update.new === null) refs.delete(update.ref)
    else refs.set(update.ref, update.new)
  }
}

/** Git cannot store both `a` and `a/b`. */
function checkNesting(refs: ReadonlyMap<string, string>): void {
  for (const ref of refs.keys()) {
    for (let at = ref.lastIndexOf("/"); at > 0; at = ref.lastIndexOf("/", at - 1)) {
      const parent = ref.slice(0, at)
      if (refs.has(parent)) throw new PushLogError("ref-conflict", `${ref} and ${parent} cannot both exist`)
    }
  }
}

function snapshotOf(etag: string, entries: ReadonlyArray<Entry>, refs: ReadonlyMap<string, string>): Snapshot {
  return { etag, seq: entries.length, operation: entries.at(-1)?.operation ?? null, refs, entries }
}

function encodeIndex(project: string, entries: ReadonlyArray<Entry>): Bytes {
  return encoder.encode(JSON.stringify({ format: FORMAT, project, entries }))
}

/** Rebuilds the refs by replaying every transaction, so a broken history cannot pass as a state. */
function decodeIndex(project: string, body: Bytes, etag: string): Snapshot {
  try {
    const index = asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)), "index")
    if (index["format"] !== FORMAT) throw invalid("unsupported index format")
    if (index["project"] !== project) throw invalid("index belongs to another project")
    if (!Array.isArray(index["entries"])) throw invalid("index has no entries")
    const refs = new Map<string, string>()
    const operations = new Set<string>()
    const entries = index["entries"].map((item: unknown): Entry => {
      const fields = asRecord(item, "entry")
      const operation = checkOperation(fields["operation"])
      if (operations.has(operation)) throw invalid(`operation ${operation} is published twice`)
      operations.add(operation)
      const updates = checkUpdates(fields["updates"])
      applyUpdates(refs, updates)
      return { operation, updates, pack: checkPackRef(fields["pack"]) }
    })
    checkNesting(refs)
    return snapshotOf(etag, entries, refs)
  } catch (cause) {
    throw new PushLogError("corrupt", `the push log of ${project} is damaged`, { cause })
  }
}

export class GitPushLog {
  readonly project: string
  readonly #storage: LogStorage
  readonly #limits: PushLogLimits

  constructor(storage: LogStorage, project: string, limits: Partial<PushLogLimits> = {}) {
    if (typeof project !== "string" || !PROJECT.test(project)) throw invalid("invalid project ID")
    this.project = project
    this.#storage = storage
    this.#limits = { ...DEFAULTS, ...limits }
    const { entries, packBytes, attempts, backoffMs } = this.#limits
    if (![entries, packBytes, attempts].every((n) => Number.isSafeInteger(n) && n > 0) || !(backoffMs >= 0)) {
      throw invalid("limits must be positive integers")
    }
    if (packBytes > MAX_PACK_BYTES) throw invalid(`packBytes is at most ${MAX_PACK_BYTES}`)
  }

  /**
   * Creates an empty log, or returns the one that exists. Call it only when provisioning a project.
   * After that a missing index means lost data, which `read` reports instead of an empty repository.
   */
  async create(): Promise<Snapshot> {
    const body = encodeIndex(this.project, [])
    const sha256 = await hexDigest("SHA-256", body)
    let cause: unknown
    for (let attempt = 0; attempt < this.#limits.attempts; attempt++) {
      await this.#pause(attempt)
      const result = await this.#storage.put(this.#indexKey, body, sha256, null)
      if (result.status === "written") return snapshotOf(result.etag, [], new Map())
      if (result.status === "conflict") return this.read()
      cause = result.cause
    }
    throw new PushLogError("unknown-outcome", `the push log of ${this.project} may not exist yet`, { cause })
  }

  /** The state now. Includes every push acknowledged before the call. */
  async read(): Promise<Snapshot> {
    const snapshot = await this.#load()
    if (snapshot === null) throw new PushLogError("unavailable", "storage answered an unconditional read with no content")
    return snapshot
  }

  /** Resolves only after the push is durable and published. Safe to repeat with the same operation ID. */
  async push(request: PushRequest): Promise<PushResult> {
    const operation = checkOperation(request.operation)
    const updates = checkUpdates(request.updates)
    const bytes = request.pack
    const pack = bytes === null ? null : await describePack(bytes, this.#limits.packBytes)
    const entry: Entry = { operation, updates, pack }

    let uploaded = false
    let last: unknown
    /** The ETag an index write with no known result was conditional on. */
    let pending: string | null = null

    for (let attempt = 0; attempt < this.#limits.attempts; attempt++) {
      await this.#pause(attempt)
      try {
        const snapshot = await this.read()
        const at = snapshot.entries.findIndex((published) => published.operation === operation)
        const published = snapshot.entries[at]
        if (published !== undefined) {
          if (JSON.stringify(published) !== JSON.stringify(entry)) {
            throw new PushLogError("operation-conflict", `operation ${operation} already names a different push`)
          }
          return { seq: at + 1, entry: published, replayed: true, snapshot }
        }
        // The index moved on without this operation, so the write it was conditional on can no longer land.
        if (pending !== snapshot.etag) pending = null

        const refs = new Map(snapshot.refs)
        applyUpdates(refs, updates)
        checkNesting(refs)
        const entries = [...snapshot.entries, entry]
        const body = encodeIndex(this.project, entries)
        if (entries.length > this.#limits.entries || body.length > MAX_INDEX_BYTES) {
          throw new PushLogError("full", `the push log of ${this.project} is full and needs compaction`)
        }

        if (!uploaded && bytes !== null && pack !== null) await this.#upload(bytes, pack)
        uploaded = true

        const result = await this.#storage.put(this.#indexKey, body, await hexDigest("SHA-256", body), snapshot.etag)
        if (result.status === "written") {
          return { seq: entries.length, entry, replayed: false, snapshot: snapshotOf(result.etag, entries, refs) }
        }
        if (result.status === "unknown") {
          pending = snapshot.etag
          last = result.cause
        } else {
          last = new Error("another push won the index")
        }
      } catch (error) {
        last = error
        if (!(error instanceof PushLogError && error.code === "unavailable")) {
          if (pending === null) throw error
          break
        }
      }
    }
    throw pending === null
      ? new PushLogError("unavailable", `operation ${operation} was not published`, { cause: last })
      : new PushLogError("unknown-outcome", `operation ${operation} may be published; retry with the same ID`, { cause: last })
  }

  /**
   * Brings a cache up to date. Serve current refs only after this resolves. If it rejects, the
   * cache's refs are unverified and the request must fail.
   */
  async hydrate(cache: GitCache): Promise<Cursor> {
    const from = cache.cursor
    const snapshot = await this.#load(from?.etag)
    if (snapshot === null) {
      if (from === null) throw new PushLogError("unavailable", "storage answered an unconditional read with no content")
      return from
    }
    const applied = from?.seq ?? 0
    const lastApplied = snapshot.entries[applied - 1]?.operation ?? null
    if (applied > snapshot.seq || lastApplied !== (from?.operation ?? null)) {
      throw new PushLogError("corrupt", `the push log of ${this.project} no longer contains what this cache applied`)
    }
    for (const { pack } of snapshot.entries.slice(applied)) {
      if (pack !== null) await cache.ingest(pack, () => this.#loadPack(pack))
    }
    await cache.publish(snapshot)
    return snapshot
  }

  get #indexKey(): string {
    return `v1/${this.project}/index.json`
  }

  #packKey(pack: PackRef): string {
    return `v1/${this.project}/packs/${pack.sha256}.pack`
  }

  /** Null means unchanged since `etag`. */
  async #load(etag?: string): Promise<Snapshot | null> {
    const result = await this.#storage.get(this.#indexKey, MAX_INDEX_BYTES, etag)
    if (result.status === "unchanged") return null
    if (result.status === "missing") throw new PushLogError("missing", `project ${this.project} has no push log`)
    return decodeIndex(this.project, result.body, result.etag)
  }

  /** Null means absent. Bytes that do not match the name never leave here. */
  async #fetchPack(pack: PackRef): Promise<Bytes | null> {
    const result = await this.#storage.get(this.#packKey(pack), pack.size)
    if (result.status === "unchanged") throw new PushLogError("unavailable", "storage returned no pack content")
    if (result.status === "missing") return null
    if (result.body.length !== pack.size || (await hexDigest("SHA-256", result.body)) !== pack.sha256) {
      throw new PushLogError("corrupt", `pack ${pack.sha256} does not match its name`)
    }
    return result.body
  }

  async #loadPack(pack: PackRef): Promise<Bytes> {
    const bytes = await this.#fetchPack(pack)
    if (bytes === null) throw new PushLogError("corrupt", `published pack ${pack.sha256} is missing`)
    return bytes
  }

  /** Repeating an upload is harmless: the name fixes the content and the write requires absence. */
  async #upload(bytes: Bytes, pack: PackRef): Promise<void> {
    const result = await this.#storage.put(this.#packKey(pack), bytes, pack.sha256, null)
    if (result.status === "written") return
    if (result.status === "conflict" && (await this.#fetchPack(pack)) !== null) return
    throw new PushLogError("unavailable", `pack ${pack.sha256} is not confirmed durable`, {
      cause: result.status === "unknown" ? result.cause : undefined,
    })
  }

  async #pause(attempt: number): Promise<void> {
    if (attempt === 0) return
    const ceiling = Math.min(2_000, this.#limits.backoffMs * 2 ** attempt)
    await new Promise((resolve) => setTimeout(resolve, Math.random() * ceiling))
  }
}
