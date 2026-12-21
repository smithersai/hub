/**
 * A Hub over inspectable stores that can fail at any chosen write, plus a client
 * that builds Git objects in memory. `checkStores` recomputes every invariant from
 * raw rows and shares no code with the Hub beyond the key layout.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { type FsLimits, HubFs, HubFsLive, HubStorageError, MetadataStore, PackStore } from "../../src/index.ts"
import type { BranchRow, CommitRow, ObjectRow, PackRow, ProjectState, TrashRow, UsageRow } from "../../src/internal/fsModel.ts"
import { encodeCommit, encodeTree, hashObject, parseCommit, parseTree, type TreeItem } from "../../src/internal/gitObject.ts"
import { inflateExact, type RawObject, writePack } from "../../src/internal/gitPack.ts"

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
        this.read(() =>
          this.rows(ns, range.prefix)
            .filter(([k]) => range.after === undefined || k > range.after)
            .slice(0, range.limit)
            .map(([key, valueJson]) => ({ key, valueJson }))
        ),
      put: (ns, key, value) => this.write(() => void this.meta.set(at(ns, key), value)),
      del: (ns, key) => this.write(() => void this.meta.delete(at(ns, key))),
      createIfAbsent: (ns, key, value) => this.write(() => this.swap(ns, key, undefined, value)),
      compareAndSwap: (ns, key, expected, next) => this.write(() => this.swap(ns, key, expected, next)),
      atomic: (tx) =>
        this.write(() => {
          if (tx.checks.some((c) => this.meta.get(at(c.namespace, c.key)) !== c.expectedJson)) return false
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

export type Files = Readonly<Record<string, string>>

/** Git objects by ID, built without the git binary. */
export class Client {
  readonly objects = new Map<string, RawObject>()
  private tick = 1_700_000_000

  put(object: RawObject): string {
    const oid = hashObject(object.kind, object.bytes)
    this.objects.set(oid, object)
    return oid
  }
  tree(files: Files): string {
    const items: Array<TreeItem> = []
    const folders = new Map<string, Record<string, string>>()
    for (const [path, content] of Object.entries(files)) {
      const slash = path.indexOf("/")
      if (slash < 0) items.push({ name: path, mode: 0o100644, oid: this.put({ kind: "blob", bytes: Buffer.from(content) }) })
      else (folders.get(path.slice(0, slash)) ?? folders.set(path.slice(0, slash), {}).get(path.slice(0, slash))!)[path.slice(slash + 1)] = content
    }
    for (const [name, inner] of folders) items.push({ name, mode: 0o040000, oid: this.tree(inner) })
    return this.put({ kind: "tree", bytes: encodeTree(items) })
  }
  commit(files: Files, parents: ReadonlyArray<string>, message = "m"): string {
    return this.put({ kind: "commit", bytes: encodeCommit({ tree: this.tree(files), parents, name: "ada", email: "a@b", atSec: this.tick++, message }) })
  }
  reach(oid: string, out = new Set<string>()): Set<string> {
    const object = this.objects.get(oid)
    if (out.has(oid) || object === undefined) return out
    out.add(oid)
    if (object.kind === "commit") {
      const commit = parseCommit(object.bytes)
      this.reach(commit.tree, out)
      for (const parent of commit.parents) this.reach(parent, out)
    }
    if (object.kind === "tree") for (const item of parseTree(object.bytes)) this.reach(item.oid, out)
    return out
  }
  pack(want: string, have: ReadonlyArray<string> = []): Uint8Array {
    const held = new Set<string>()
    for (const oid of have) this.reach(oid, held)
    return writePack([...this.reach(want)].filter((oid) => !held.has(oid)).map((oid) => this.objects.get(oid)!))
  }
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
    const pack = stores.packs.get(`${account}/${row.pack}`)
    if (pack === undefined) {
      bad.push(`object ${oid} names a missing pack`)
      continue
    }
    const bytes = inflateExact(pack.subarray(row.offset, row.offset + row.length), row.size).data
    if (hashObject(row.kind, bytes) !== oid) bad.push(`object ${oid} has other bytes`)
    if (row.data !== undefined && !Buffer.from(row.data, "base64").equals(bytes)) bad.push(`object ${oid} has a wrong inline copy`)
    if (row.in.length === 0) bad.push(`object ${oid} is in no project`)
    contents.set(key, bytes)
    live.set(`${account}/${row.pack}`, (live.get(`${account}/${row.pack}`) ?? 0) + 1)
    const sum = usage.get(account) ?? { uniqueBytes: 0, files: 0, metadataBytes: 0, metadataObjects: 0 }
    usage.set(account, row.kind === "blob" ? { ...sum, uniqueBytes: sum.uniqueBytes + row.size, files: sum.files + 1 } : { ...sum, metadataBytes: sum.metadataBytes + row.size, metadataObjects: sum.metadataObjects + 1 })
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
    if (done.has(`${project} ${oid}`)) return
    done.add(`${project} ${oid}`)
    const bytes = holds(project, oid)
    if (bytes === undefined) return void bad.push(`${project} lost ${kind} ${oid}`)
    if (kind === "tree") for (const item of parseTree(bytes)) walk(project, item.oid, item.mode === 0o040000 ? "tree" : "blob")
  }
  const commits = new Map(stores.parsed<CommitRow>("fs_commit"))
  for (const [key, row] of commits) {
    const [project, oid] = key.split(":") as [string, string]
    walk(project, oid, "commit")
    walk(project, row.tree, "tree")
    for (const parent of row.parents) if (!commits.has(`${project}:${parent}`)) bad.push(`${project} commit ${oid} is closed but parent ${parent} is not`)
  }
  const branches = stores.parsed<BranchRow>("fs_branch")
  for (const [project, state] of stores.parsed<ProjectState>("fs_state")) {
    const mine = branches.filter(([k]) => k.startsWith(`${project}:`))
    if (mine.length !== state.branches) bad.push(`${project} counts ${state.branches} branches, has ${mine.length}`)
    const trash = stores.parsed<TrashRow>("fs_trash", `${project}:`).map(([, t]) => t.branch)
    for (const row of [...mine.map(([, b]) => b), ...trash]) {
      if (commits.get(`${project}:${row.head}`)?.tree !== row.tree) bad.push(`${project} ${row.name} names an unsaved commit`)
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
  const queue = [...stores.parsed<BranchRow>("fs_branch", `${project}:`).map(([, b]) => b.head), ...stores.parsed<TrashRow>("fs_trash", `${project}:`).map(([, t]) => t.branch.head)]
  while (queue.length > 0) {
    const oid = queue.pop()!
    if (out.has(oid)) continue
    out.add(oid)
    queue.push(...(commits.get(`${project}:${oid}`)?.parents ?? []))
  }
  return out
}
