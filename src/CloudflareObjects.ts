/**
 * The Hub on Cloudflare: one Durable Object per account, and one directory object.
 *
 * - An account object holds everything of one account: its projects, branches, trash, commits,
 *   object rows, pack rows and usage. Two accounts share nothing, so neither can fill or stall
 *   the other. It collects on its own alarm.
 * - The directory object spans accounts: who may list which project, and the older snapshot
 *   storage (`Hub`), whose sandboxes can mount projects of several accounts.
 * - `routeHubRequest` is the Worker. It checks the token, picks the object and passes the
 *   request on. Paths outside `/v1/` never leave it, which is what keeps the objects' own
 *   `/internal/` calls out of reach.
 *
 * A Durable Object class delegates to `makeAccountObject` or `makeDirectoryObject`.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { FsError, type FsErrorCode, HubStorageError } from "./Errors.vibe"
import { type FsLimits, type FsProject, HubFs, HubFsLive } from "./Fs.vibe"
import type { FsDirectory } from "./FsDirectory.vibe"
import { COLLECT_EVERY_MS, collectOne } from "./FsSchedule.vibe"
import { handleHubRequest } from "./Http.vibe"
import { authenticateRequest } from "./HttpRequest.vibe"
import { HubLive } from "./Hub.vibe"
import { type DurableSqlStorage, makeDurableSqlExecutor } from "./internal/doSqlite.ts"
import { withBearer } from "./internal/gitWire.ts"
import { MetadataStoreSql } from "./MetadataStore.vibe"
import { ObjectStoreR2, type R2BucketBinding } from "./ObjectStore.vibe"
import { type PackBucketBinding, PackStoreR2 } from "./PackStore.vibe"

export interface HubObjectStub {
  fetch(request: Request): Promise<Response>
}

export interface HubObjectNamespace {
  idFromName(name: string): unknown
  get(id: never): HubObjectStub
}

export interface HubObjectStorage extends DurableSqlStorage {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<unknown>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
}

export interface HubObjectsEnv {
  readonly HUB_ACCOUNTS: HubObjectNamespace
  readonly HUB_DIRECTORY: HubObjectNamespace
  readonly PACK_BUCKET: PackBucketBinding
  readonly OBJECT_STORE_BUCKET: R2BucketBinding
  readonly HUB_AUTH_SECRET: string
  /** Changes only the limits it names. */
  readonly FS_LIMITS?: Partial<FsLimits>
  readonly COLLECT_EVERY_MS?: number
}

/** A Worker has 128 MB for everything it holds at once. `bytesAtOnce` is what uploads and batch reads may take of it. */
export const WORKER_FS_LIMITS = {
  packBytes: 16 * 1024 * 1024,
  objectBytes: 16 * 1024 * 1024,
  treeBytes: 8 * 1024 * 1024,
  packObjects: 10_000,
  // Whoever reads a large file holds one part of it at a time.
  partBytes: 4 * 1024 * 1024,
  packInflatedBytes: 128 * 1024 * 1024,
  deltaPackInflatedBytes: 24 * 1024 * 1024,
  batchBytes: 8 * 1024 * 1024,
  bytesAtOnce: 24 * 1024 * 1024
} satisfies Partial<FsLimits>

export const workerFsLimits = (overrides: Partial<FsLimits> = {}): Partial<FsLimits> => ({ ...WORKER_FS_LIMITS, ...overrides })

const ACCOUNT_HEADER = "x-smithers-hub-account"
const DIRECTORY = "directory"
const ACCOUNT = /^[A-Za-z0-9._-]{1,128}$/
const MAX_CREATE_BYTES = 64 * 1024

const directoryOf = (env: HubObjectsEnv): HubObjectStub => env.HUB_DIRECTORY.get(env.HUB_DIRECTORY.idFromName(DIRECTORY) as never)
const accountOf = (env: HubObjectsEnv, account: string): HubObjectStub => env.HUB_ACCOUNTS.get(env.HUB_ACCOUNTS.idFromName(account) as never)

interface InternalFailure {
  readonly code?: FsErrorCode
  readonly message: string
}

/** One call between objects. An `FsError` crosses as itself; anything else is storage that did not answer. */
function ask<A>(stub: HubObjectStub, operation: string, input: unknown): Effect.Effect<A, FsError | HubStorageError> {
  return Effect.tryPromise({
    try: async () => {
      const response = await stub.fetch(new Request(`https://hub.internal/internal/${operation}`, { method: "POST", body: JSON.stringify(input) }))
      const body = (await response.json()) as { readonly value?: A; readonly failure?: InternalFailure }
      if (body.failure?.code !== undefined) throw new FsError({ code: body.failure.code, message: body.failure.message })
      if (body.failure !== undefined || !response.ok) throw new Error(body.failure?.message ?? `status ${response.status}`)
      return body.value as A
    },
    catch: (cause) => (cause instanceof FsError ? cause : new HubStorageError({ operation: `objects.${operation}`, message: String(cause), cause }))
  })
}

type Operations = Readonly<Record<string, (input: never) => Effect.Effect<unknown, FsError | HubStorageError | { readonly _tag: string; readonly message: string }>>>

async function answer(operations: Operations, request: Request): Promise<Response> {
  const name = new URL(request.url).pathname.slice("/internal/".length)
  const operation = Object.hasOwn(operations, name) ? operations[name] : undefined
  if (operation === undefined) return Response.json({ failure: { message: "unknown operation" } }, { status: 404 })
  const exit = await Effect.runPromiseExit(Effect.result(operation((await request.json()) as never)))
  if (Exit.isFailure(exit)) return Response.json({ failure: { message: "defect" } }, { status: 500 })
  if (exit.value._tag === "Success") return Response.json({ value: exit.value.success ?? null })
  const error = exit.value.failure
  return Response.json({ failure: { message: error.message, ...(error instanceof FsError ? { code: error.code } : {}) } satisfies InternalFailure }, { status: 500 })
}

const isInternal = (request: Request): boolean => new URL(request.url).pathname.startsWith("/internal/")

function remoteDirectory(env: HubObjectsEnv): FsDirectory {
  const tell = (operation: string, input: unknown): Effect.Effect<void, HubStorageError> =>
    ask<void>(directoryOf(env), operation, input).pipe(
      Effect.mapError((e) => (e instanceof FsError ? new HubStorageError({ operation, message: e.message }) : e))
    )
  return {
    addProject: (project, owner) => ask<void>(directoryOf(env), "addProject", { project, owner }),
    setOwner: (account, owner) => tell("setOwner", { account, owner }),
    addMember: (actor, project) => tell("addMember", { actor, project }),
    removeMember: (actor, project) => tell("removeMember", { actor, project }),
    // Only the directory object lists, and it does so from its own rows.
    list: () => Effect.fail(new HubStorageError({ operation: "objects.list", message: "an account object has no catalog" }))
  }
}

/** Everything of one account. `account` is learned from the first request, and is the same for the object's life. */
export function makeAccountObject(storage: HubObjectStorage, env: HubObjectsEnv): HubObjectStub & { alarm(): Promise<void> } {
  let held: string | undefined
  let scheduled = false
  const every = env.COLLECT_EVERY_MS ?? COLLECT_EVERY_MS
  const metadata = MetadataStoreSql(makeDurableSqlExecutor(storage))
  const services = Layer.mergeAll(
    HubFsLive(workerFsLimits(env.FS_LIMITS), { holds: (account) => account === held, directory: remoteDirectory(env) }).pipe(
      Layer.provide(Layer.mergeAll(PackStoreR2(env.PACK_BUCKET), metadata))
    ),
    // The gateway asks for a `Hub`. This one is over the account's own rows, where there is no snapshot project.
    HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreR2(env.OBJECT_STORE_BUCKET), metadata)))
  )
  const runtime = ManagedRuntime.make(services)
  const withFs = <A, E>(use: (fs: Effect.Success<typeof HubFs>) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.flatMap(Effect.promise(() => runtime.runPromise(HubFs)), use)
  const operations: Operations = {
    describe: (input: { actor: string; projects: ReadonlyArray<string> }) => withFs((fs) => fs.describe(input.actor, input.projects)),
    createAccount: (input: { account: string; owner: string }) => withFs((fs) => fs.createAccount(input.account, input.owner)),
    transferAccount: (input: { account: string; from: string; to: string }) => withFs((fs) => fs.transferAccount(input.account, input.from, input.to))
  }
  return {
    async fetch(request) {
      if (isInternal(request)) return answer(operations, request)
      held ??= request.headers.get(ACCOUNT_HEADER) ?? undefined
      const response = await runtime.runPromise(handleHubRequest(request, { authSecret: env.HUB_AUTH_SECRET }))
      // An answer means there is a project here, so there will be something to collect.
      if (!scheduled && response.ok) {
        if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + every)
        scheduled = true
      }
      return response
    },
    /**
     * Collect one project, then ask to be woken for the next. The cursor moves on before the
     * work starts, so a project too large to collect here cannot keep the others from it.
     */
    async alarm() {
      await storage.setAlarm(Date.now() + every)
      const after = (await storage.get("collected")) as string | undefined
      const project = await runtime.runPromise(Effect.flatMap(HubFs, (fs) => fs.nextProject(after)))
      if (project === null) {
        await storage.delete("collected")
        return
      }
      await storage.put("collected", project)
      await runtime.runPromise(collectOne(project))
      await storage.setAlarm(Date.now())
    }
  }
}

/** The catalog, and the older snapshot storage. */
export function makeDirectoryObject(storage: HubObjectStorage, env: HubObjectsEnv): HubObjectStub {
  const metadata = MetadataStoreSql(makeDurableSqlExecutor(storage))
  const services = Layer.mergeAll(
    HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreR2(env.OBJECT_STORE_BUCKET), metadata))),
    HubFsLive(workerFsLimits(env.FS_LIMITS), {
      holds: () => false,
      describe: (account, actor, projects) => ask<ReadonlyArray<FsProject>>(accountOf(env, account), "describe", { actor, projects })
    }).pipe(Layer.provide(Layer.mergeAll(PackStoreR2(env.PACK_BUCKET), metadata)))
  )
  const runtime = ManagedRuntime.make(services)
  const directory = runtime.runPromise(Effect.map(HubFs, (fs) => fs.directory))
  directory.catch(() => undefined)
  const withDirectory = <A, E>(use: (own: FsDirectory) => Effect.Effect<A, E>): Effect.Effect<A, E> => Effect.flatMap(Effect.promise(() => directory), use)
  const operations: Operations = {
    addProject: (input: { project: string; owner: string }) => withDirectory((own) => own.addProject(input.project, input.owner)),
    setOwner: (input: { account: string; owner: string }) => withDirectory((own) => own.setOwner(input.account, input.owner)),
    addMember: (input: { actor: string; project: string }) => withDirectory((own) => own.addMember(input.actor, input.project)),
    removeMember: (input: { actor: string; project: string }) => withDirectory((own) => own.removeMember(input.actor, input.project))
  }
  return {
    fetch: (request) => (isInternal(request) ? answer(operations, request) : runtime.runPromise(handleHubRequest(request, { authSecret: env.HUB_AUTH_SECRET })))
  }
}

/** The account a path names, or whose project the body of `POST /v1/fs/projects` asks for. */
function accountInPath(path: string): string | undefined {
  const parts = path.split("/").slice(1)
  const raw = parts[1] === "git" ? parts[2] : parts[1] === "fs" && (parts[2] === "projects" || parts[2] === "accounts") ? parts[3] : undefined
  if (raw === undefined || raw === "") return undefined
  try {
    const account = decodeURIComponent(raw)
    return ACCOUNT.test(account) && account !== "." && account !== ".." ? account : undefined
  } catch {
    return undefined
  }
}

async function smallBody(request: Request): Promise<Uint8Array | undefined> {
  const reader = request.body?.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    const next = await reader?.read()
    if (next === undefined || next.done) return new Uint8Array(await new Blob(chunks as Array<Uint8Array<ArrayBuffer>>).arrayBuffer())
    total += next.value.byteLength
    if (total > MAX_CREATE_BYTES) {
      await reader?.cancel()
      return undefined
    }
    chunks.push(next.value)
  }
}

/** The Worker's `fetch`. */
export async function routeHubRequest(env: HubObjectsEnv, request: Request): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (!pathname.startsWith("/v1/")) return Response.json({ error: "There is no such route." }, { status: 404 })
  const headers = new Headers(request.headers)
  headers.delete(ACCOUNT_HEADER)
  const creating = request.method === "POST" && /^\/v1\/fs\/projects\/?$/.test(pathname)
  let account = accountInPath(pathname)
  if (account === undefined && !creating) return directoryOf(env).fetch(new Request(request, { headers }))
  // A stranger must not be able to wake an object for any name they type.
  const signed = pathname.startsWith("/v1/git/") ? withBearer(request) : request
  const known = await Effect.runPromiseExit(authenticateRequest(signed, { authSecret: env.HUB_AUTH_SECRET }, Date.now()))
  if (Exit.isFailure(known)) return directoryOf(env).fetch(new Request(request, { headers }))
  if (account !== undefined) {
    headers.set(ACCOUNT_HEADER, account)
    return accountOf(env, account).fetch(new Request(request, { headers }))
  }
  const body = await smallBody(request)
  if (body === undefined) return Response.json({ error: "The request body is too large.", tag: "FsError", code: "batch_too_large", retryable: false, details: { limit: MAX_CREATE_BYTES } }, { status: 413, headers: { "x-sfs-protocol": "1" } })
  try {
    const { project } = JSON.parse(new TextDecoder().decode(body)) as { readonly project?: unknown }
    if (typeof project === "string") account = accountInPath(`/v1/git/${project}`)
  } catch {
    // Not JSON. The directory object says so, in the protocol's words.
  }
  headers.delete("content-length")
  if (account !== undefined) headers.set(ACCOUNT_HEADER, account)
  const stub = account === undefined ? directoryOf(env) : accountOf(env, account)
  return stub.fetch(new Request(request.url, { method: "POST", headers, body: body as Uint8Array<ArrayBuffer> }))
}

/** What no HTTP request can do. For the operator's own code, inside the Worker. */
export function makeHubAdmin(env: HubObjectsEnv): {
  /** Give an account that is not its owner's own name to someone. */
  createAccount(account: string, owner: string): Promise<void>
  /** Hand an account and all its projects to someone else. Safe to repeat. */
  transferAccount(account: string, from: string, to: string): Promise<void>
} {
  return {
    createAccount: (account, owner) => Effect.runPromise(ask<void>(accountOf(env, account), "createAccount", { account, owner })),
    transferAccount: (account, from, to) => Effect.runPromise(ask<void>(accountOf(env, account), "transferAccount", { account, from, to }))
  }
}
