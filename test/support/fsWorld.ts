/**
 * A Hub over inspectable stores that can fail at any chosen write. `checkStores` recomputes every invariant from
 * raw rows and shares no code with the Hub beyond the key layout.
 */
import { crc32 } from "node:zlib"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { type FsLimits, HubFs, HubFsLive, HubStorageError, MetadataStore, type MetadataTransaction, PackStore } from "../../src/index.ts"
import type { BranchRow, CommitRow, ObjectRow, PackRow, ProjectState, TrashRow, UsageRow } from "../../src/internal/fsModel.ts"
import { hashObject, parseTree } from "../../src/internal/gitObject.ts"
export { Client, type Files, submodule } from "./fsClient.ts"
import { inflateExact } from "../../src/internal/gitPack.ts"

export interface Snapshot {
  readonly meta: ReadonlyMap<string, string>
  readonly packs: ReadonlyMap<string, Uint8Array>
}

const at = (ns: string, key: string): string => `${ns}\u0000${key}`

export class Stores {
  meta = new Map<string, string>()
  packs = new Map<string, Uint8Array>()
  writes = 0
  /** Fail write number `n`, before it applies or after (a lost reply). */
  fuse: { readonly n: number; readonly when: "before" | "after" } | undefined
  pause: (() => Effect.Effect<void>) | undefined
  /** Sees each transaction just before it applies. */
  committing: ((transaction: MetadataTransaction) => void) | undefined
  /** Runs before a scan of a namespace reads it. */
  scanning: ((ns: string) => Effect.Effect<void>) | undefined

  snapshot(): Snapshot {
    return { meta: new Map(this.meta), packs: new Map(this.packs) }
  }
  restore(from: Snapshot): void {
    this.meta = new Map(from.meta)
    this.packs = new Map(from.packs)
    this.writes = 0
    this.fuse = undefined
  }

  private read<A>(run: () => A): Effect.Effect<A, HubStorageError> {
    return Effect.andThen(this.pause?.() ?? Effect.void, Effect.sync(run))
  }
  private write<A>(run: () => A): Effect.Effect<A, HubStorageError> {
    return Effect.andThen(
      this.pause?.() ?? Effect.void,
      Effect.suspend(() => {
        const hit = ++this.writes === this.fuse?.n
        const crash = Effect.fail(new HubStorageError({ operation: "test.crash", message: "crashed" }))
        if (hit && this.fuse?.when === "before") return crash
        const value = run()
        return hit ? crash : Effect.succeed(value)
      })
    )
  }

  readonly layer: Layer.Layer<MetadataStore | PackStore> = Layer.mergeAll(
    Layer.succeed(MetadataStore, {
      get: (ns, key) => this.read(() => this.meta.get(at(ns, key))),
      getMany: (ns, keys) => this.read(() => keys.map((key) => this.meta.get(at(ns, key)))),
      list: (ns, prefix = "") => this.read(() => this.rows(ns, prefix).map(([, v]) => v)),
      scan: (ns, range) =>
        Effect.andThen(
          this.scanning?.(ns) ?? Effect.void,
          this.read(() =>
            this.rows(ns, range.prefix)
              .filter(([k]) => range.after === undefined || k > range.after)
              .slice(0, range.limit)
              .map(([key, valueJson]) => ({ key, valueJson }))
          )
        ),
      put: (ns, key, value) => this.write(() => void this.meta.set(at(ns, key), value)),
      del: (ns, key) => this.write(() => void this.meta.delete(at(ns, key))),
      createIfAbsent: (ns, key, value) => this.write(() => this.swap(ns, key, undefined, value)),
      compareAndSwap: (ns, key, expected, next) => this.write(() => this.swap(ns, key, expected, next)),
      atomic: (tx) =>
        this.write(() => {
          if (tx.checks.some((c) => this.meta.get(at(c.namespace, c.key)) !== c.expectedJson)) return false
          this.committing?.(tx)
          for (const w of tx.writes) this.meta.set(at(w.namespace, w.key), w.valueJson)
          for (const d of tx.deletes ?? []) this.meta.delete(at(d.namespace, d.key))
          return true
        })
    }),
    Layer.succeed(PackStore, {
      put: (account, id, bytes) =>
        this.write(() => {
          if (this.packs.has(`${account}/${id}`)) throw new Error("a pack name was used twice")
          this.packs.set(`${account}/${id}`, Uint8Array.from(bytes))
        }),
      read: (account, id, offset, length) =>
        Effect.flatMap(this.read(() => this.packs.get(`${account}/${id}`)?.slice(offset, offset + length)), (b) =>
          b?.byteLength === length ? Effect.succeed(b) : Effect.fail(new HubStorageError({ operation: "test.read", message: "missing" }))
        ),
      remove: (account, id) => this.write(() => void this.packs.delete(`${account}/${id}`))
    })
  )

  private swap(ns: string, key: string, expected: string | undefined, next: string): boolean {
    if (this.meta.get(at(ns, key)) !== expected) return false
    this.meta.set(at(ns, key), next)
    return true
  }
  rows(ns: string, prefix = ""): Array<[string, string]> {
    const head = at(ns, prefix)
    return [...this.meta].filter(([k]) => k.startsWith(head)).map(([k, v]): [string, string] => [k.slice(ns.length + 1), v]).sort(([a], [b]) => (a < b ? -1 : 1))
  }
  parsed<A>(ns: string, prefix = ""): Array<[string, A]> {
    return this.rows(ns, prefix).map(([k, v]) => [k, JSON.parse(v) as A])
  }
}

export async function openFs(stores: Stores, limits: Partial<FsLimits> = {}): Promise<Effect.Success<typeof HubFs>> {
  const context = await Effect.runPromise(Effect.scoped(Layer.build(HubFsLive(limits).pipe(Layer.provide(stores.layer)))))
  return Context.get(context, HubFs)
}

/** An object's zlib stream, from whichever packs hold it. */
function streamOf(stores: Stores, account: string, row: ObjectRow): Uint8Array | undefined {
  const pieces = (row.parts ?? [{ pack: row.pack, length: row.length }]).map((part) => stores.packs.get(`${account}/${part.pack}`)?.subarray(row.offset, row.offset + part.length))
  return pieces.includes(undefined) ? undefined : Buffer.concat(pieces as Array<Uint8Array>)
}

/** Every invariant the protocol promises, from raw rows. Returns the problems found. */
export function checkStores(stores: Stores): ReadonlyArray<string> {
  const bad: Array<string> = []
  const objects = new Map(stores.parsed<ObjectRow>("fs_object"))
  const contents = new Map<string, Uint8Array>()
  const live = new Map<string, number>()
  const usage = new Map<string, UsageRow>()
  for (const [key, row] of objects) {
    const [account, oid] = key.split("/") as [string, string]
    const stream = streamOf(stores, account, row)
    if (stream === undefined) {
      bad.push(`object ${oid} names a missing pack`)
      continue
    }
    const bytes = inflateExact(stream, row.size).data
    if (row.parts === undefined && crc32(stream) !== row.crc) bad.push(`object ${oid} has a wrong checksum`)
    if (hashObject(row.kind, bytes) !== oid) bad.push(`object ${oid} has other bytes`)
    if (row.data !== undefined && !Buffer.from(row.data, "base64").equals(bytes)) bad.push(`object ${oid} has a wrong inline copy`)
    if (row.in.length === 0) bad.push(`object ${oid} is in no project`)
    contents.set(key, bytes)
    for (const id of row.parts?.map((part) => part.pack) ?? [row.pack]) live.set(`${account}/${id}`, (live.get(`${account}/${id}`) ?? 0) + 1)
    const sum = usage.get(account) ?? { uniqueBytes: 0, files: 0, metadataBytes: 0, metadataObjects: 0 }
    usage.set(account, {
      uniqueBytes: sum.uniqueBytes + row.size,
      files: sum.files + (row.kind === "blob" ? 1 : 0),
      metadataBytes: sum.metadataBytes + (row.kind === "blob" ? 0 : row.size),
      metadataObjects: sum.metadataObjects + (row.kind === "blob" ? 0 : 1)
    })
  }
  const packRows = new Map(stores.parsed<PackRow>("fs_pack"))
  for (const [key, count] of live) if (packRows.get(key)?.live !== count || packRows.get(key)?.state !== "stored") bad.push(`pack ${key} says ${JSON.stringify(packRows.get(key))}, has ${count}`)
  for (const [key, row] of packRows) if ((live.get(key) ?? 0) !== row.live) bad.push(`pack ${key} live ${row.live} is wrong`)
  for (const key of stores.packs.keys()) if (!packRows.has(key)) bad.push(`pack ${key} is stored but unknown, so nothing can remove it`)
  for (const [account, row] of stores.parsed<UsageRow>("fs_usage")) {
    const want = usage.get(account) ?? { uniqueBytes: 0, files: 0, metadataBytes: 0, metadataObjects: 0 }
    if (JSON.stringify(row) !== JSON.stringify(want)) bad.push(`usage ${account} is ${JSON.stringify(row)}, rows say ${JSON.stringify(want)}`)
  }
  const done = new Set<string>()
  const holds = (project: string, oid: string): Uint8Array | undefined => {
    const [account, name] = project.split("/") as [string, string]
    return objects.get(`${account}/${oid}`)?.in.includes(name) ? contents.get(`${account}/${oid}`) : undefined
  }
  const walk = (project: string, oid: string, kind: "commit" | "tree" | "blob"): void => {
    // By kind, so one ID used as both a file and a folder is looked at as each.
    if (done.has(`${project} ${oid} ${kind}`)) return
    done.add(`${project} ${oid} ${kind}`)
    const bytes = holds(project, oid)
    if (bytes === undefined) return void bad.push(`${project} lost ${kind} ${oid}`)
    if (objects.get(`${project.split("/")[0]}/${oid}`)!.kind !== kind) return void bad.push(`${project} uses ${oid} as a ${kind}`)
    // A submodule names a commit of another repository, which is never stored here.
    if (kind === "tree") for (const item of parseTree(bytes)) if (item.mode !== 0o160000) walk(project, item.oid, item.mode === 0o040000 ? "tree" : "blob")
  }
  const commits = new Map(stores.parsed<CommitRow>("fs_commit"))
  for (const [key, row] of commits) {
    const [project, oid] = key.split(":") as [string, string]
    walk(project, oid, "commit")
    walk(project, row.tree, "tree")
    for (const parent of row.parents) if (!commits.has(`${project}:${parent}`)) bad.push(`${project} commit ${oid} is closed but parent ${parent} is not`)
  }
  const below = (project: string, from: string, oid: string): boolean => {
    const seen = new Set<string>()
    const queue = [from]
    while (queue.length > 0) {
      const at = queue.pop()!
      if (at === oid) return true
      if (!seen.has(at)) queue.push(...(commits.get(`${project}:${at}`)?.parents ?? []))
      seen.add(at)
    }
    return false
  }
  const branches = stores.parsed<BranchRow>("fs_branch")
  for (const [project, state] of stores.parsed<ProjectState>("fs_state")) {
    const mine = branches.filter(([k]) => k.startsWith(`${project}:`))
    if (mine.length !== state.branches) bad.push(`${project} counts ${state.branches} branches, has ${mine.length}`)
    const trash = stores.parsed<TrashRow>("fs_trash", `${project}:`).filter(([, t]) => t.purging !== true).map(([, t]) => t.branch)
    for (const row of [...mine.map(([, b]) => b), ...trash]) {
      if (commits.get(`${project}:${row.head}`)?.tree !== row.tree) bad.push(`${project} ${row.name} names an unsaved commit`)
      // Collection keeps only what heads reach, so a base outside that would be lost, or keep what was purged.
      if (row.baseCommit !== null && !below(project, row.head, row.baseCommit)) bad.push(`${project} ${row.name} has a base that is not in its history`)
      if (row.revision > state.revision) bad.push(`${project} ${row.name} is ahead of its project`)
    }
    if (!stores.meta.has(at("repo", project))) bad.push(`${project} has state but no project`)
  }
  return bad
}

/** Heads a person can still get back: every branch, every trash entry, and all their history. */
export function recoverable(stores: Stores, project: string): Set<string> {
  const commits = new Map(stores.parsed<CommitRow>("fs_commit", `${project}:`))
  const out = new Set<string>()
  const queue = [...stores.parsed<BranchRow>("fs_branch", `${project}:`).map(([, b]) => b.head), ...stores.parsed<TrashRow>("fs_trash", `${project}:`).filter(([, t]) => t.purging !== true).map(([, t]) => t.branch.head)]
  while (queue.length > 0) {
    const oid = queue.pop()!
    if (out.has(oid)) continue
    out.add(oid)
    queue.push(...(commits.get(`${project}:${oid}`)?.parents ?? []))
  }
  return out
}

/** Objects a project still serves though nothing a person can get back leads to them. */
export function strays(stores: Stores, project: string): ReadonlyArray<string> {
  const [account, name] = project.split("/") as [string, string]
  const objects = new Map(stores.parsed<ObjectRow>("fs_object", `${account}/`).map(([key, row]) => [key.slice(account.length + 1), row]))
  const commits = new Map(stores.parsed<CommitRow>("fs_commit", `${project}:`))
  const led = recoverable(stores, project)
  const queue = [...led].map((oid) => commits.get(`${project}:${oid}`)!.tree)
  while (queue.length > 0) {
    const tree = queue.pop()!
    if (led.has(tree)) continue
    led.add(tree)
    const row = objects.get(tree)!
    for (const item of parseTree(inflateExact(streamOf(stores, account, row)!, row.size).data)) {
      if (item.mode === 0o040000) queue.push(item.oid)
      else if (item.mode !== 0o160000) led.add(item.oid)
    }
  }
  return [...objects].filter(([oid, row]) => row.in.includes(name) && !led.has(oid)).map(([oid]) => oid)
}
