/** A real Hub on a real port, a small protocol client, and real Git in temporary directories. */
import { execFileSync, spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeOs from "node:os"
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import {
  type FsLimits,
  Hub,
  HubFs,
  HubFsLive,
  HubLive,
  MetadataStoreMemory,
  MetadataStoreSqlite,
  ObjectStoreMemory,
  PackStoreDisk,
  PackStoreMemory,
  signAuthToken,
  startNodeHubServer
} from "../../src/index.ts"
import { sendLarge } from "./largeFile.ts"

export const SECRET = "test-secret-of-32-bytes-exactly!"
const made: Array<string> = []

export function tempDir(): string {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "hubfs-"))
  made.push(dir)
  return dir
}

export function removeTempDirs(): void {
  for (const dir of made.splice(0)) nodeFs.rmSync(dir, { recursive: true, force: true })
}

export function token(actor: string, repos?: ReadonlyArray<string>): string {
  const now = Date.now()
  return signAuthToken(SECRET, { actor, iatMs: now - 1_000, expMs: now + 3_600_000, ...(repos !== undefined ? { repos } : {}) })
}

export interface TestHub {
  readonly url: string
  readonly fs: Effect.Success<typeof HubFs>
  grant(actor: string, project: string, targetActor: string, role: "maintainer" | "contributor" | "viewer"): Promise<void>
  /** A project in the snapshot format, as the old routes make it. */
  legacy(actor: string, org: string, name: string): Promise<void>
  readonly vcs: Effect.Success<typeof Hub>
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>
  close(): Promise<void>
}

export async function startHub(options: { readonly host?: string; readonly dir?: string; readonly limits?: Partial<FsLimits>; readonly withoutFs?: boolean; readonly collectEveryMs?: number } = {}): Promise<TestHub> {
  const stores =
    options.dir === undefined
      ? Layer.mergeAll(MetadataStoreMemory, PackStoreMemory)
      : Layer.mergeAll(MetadataStoreSqlite(nodePath.join(options.dir, "meta.db")), PackStoreDisk(nodePath.join(options.dir, "packs")))
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(HubLive, HubFsLive(options.limits)).pipe(Layer.provide(Layer.mergeAll(stores, ObjectStoreMemory())))
  )
  const fs = await runtime.runPromise(HubFs)
  const vcs = await runtime.runPromise(Hub)
  const start = startNodeHubServer(0, options.host ?? "127.0.0.1", { authSecret: SECRET, ...(options.collectEveryMs === undefined ? {} : { collectEveryMs: options.collectEveryMs }) })
  const server = await (options.withoutFs === true ? Effect.runPromise(Effect.provideService(start, Hub, vcs)) : runtime.runPromise(start))
  return {
    url: server.url,
    fs,
    grant: async (actor, project, targetActor, role) => void (await runtime.runPromise(fs.setMember({ actor }, project, targetActor, role))),
    vcs,
    legacy: async (actor, org, name) => void (await runtime.runPromise(vcs.createRepo({ actor, org, name, visibility: "private" }))),
    run: (effect) => runtime.runPromise(effect),
    close: async () => {
      await server.close()
      await runtime.dispose()
    }
  }
}

export interface Reply {
  readonly status: number
  readonly headers: Headers
  readonly bytes: Uint8Array
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly json: any
}

export async function call(hub: { readonly url: string }, actor: string | { readonly token: string }, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const raw = body instanceof Uint8Array
  const response = await fetch(`${hub.url}/v1/fs${path}`, {
    method,
    headers: { authorization: `Bearer ${typeof actor === "string" ? token(actor) : actor.token}`, ...headers },
    ...(body === undefined ? {} : { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) })
  })
  const bytes = new Uint8Array(await response.arrayBuffer())
  let json: unknown
  try {
    json = JSON.parse(Buffer.from(bytes).toString())
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, bytes, json }
}

function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"],
    PWD: cwd,
    HOME: cwd,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // An empty helper clears the list: Apple's Git ships one that writes to the login keychain.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@example.dev",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@example.dev"
  }
}

/** Real Git in one temporary working tree. */
export class Repo {
  readonly dir: string
  constructor(dir?: string) {
    this.dir = dir ?? tempDir()
    if (dir === undefined) this.git("init", "-q", "-b", "main")
  }
  gitBytes(args: ReadonlyArray<string>, input?: string | Uint8Array): Buffer {
    return execFileSync("git", args, { cwd: this.dir, env: gitEnv(this.dir), maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"], ...(input !== undefined ? { input } : {}) })
  }
  git(...args: ReadonlyArray<string>): string {
    return this.gitBytes(args).toString().trim()
  }
  /** Run without throwing. Asynchronous Git must not block the in-process server, so network commands use this file's `gitAsync`. */
  try(...args: ReadonlyArray<string>): { readonly status: number | null; readonly out: string } {
    const result = spawnSync("git", args, { cwd: this.dir, env: gitEnv(this.dir) })
    return { status: result.status, out: `${result.stdout}${result.stderr}` }
  }
  async net(...args: ReadonlyArray<string>): Promise<{ readonly status: number; readonly out: string }> {
    const { spawn } = await import("node:child_process")
    return new Promise((resolve) => {
      const child = spawn("git", args, { cwd: this.dir, env: gitEnv(this.dir) })
      let out = ""
      child.stdout.on("data", (b) => (out += b))
      child.stderr.on("data", (b) => (out += b))
      child.on("close", (status) => resolve({ status: status ?? -1, out }))
    })
  }
  write(files: Readonly<Record<string, string | null>>): void {
    for (const [path, content] of Object.entries(files)) {
      const full = nodePath.join(this.dir, path)
      if (content === null) nodeFs.rmSync(full, { recursive: true, force: true })
      else {
        nodeFs.mkdirSync(nodePath.dirname(full), { recursive: true })
        nodeFs.writeFileSync(full, content)
      }
    }
  }
  commit(files: Readonly<Record<string, string | null>>, message = "change"): string {
    this.write(files)
    this.git("add", "-A")
    this.git("commit", "-q", "--allow-empty", "-m", message)
    return this.git("rev-parse", "HEAD")
  }
  /** The upload in `docs/fs-protocol.md` section 5. */
  pack(want: string, have: ReadonlyArray<string> = [], ...flags: ReadonlyArray<string>): Uint8Array {
    return new Uint8Array(this.gitBytes(["pack-objects", "--revs", "--stdout", "-q", ...(flags.length > 0 ? flags : ["--thin"])], [want, ...have.map((oid) => `^${oid}`)].join("\n") + "\n"))
  }
}

/** Upload and push, as a daemon does after `git commit`. */
export async function save(hub: { readonly url: string }, actor: string, project: string, branch: string, repo: Repo, expectedHead: string | null, head: string, extra: Record<string, unknown> = {}): Promise<Reply> {
  const uploaded = await call(hub, actor, "POST", `/projects/${project}/packs`, repo.pack(head, expectedHead === null ? [] : [expectedHead]))
  if (uploaded.status !== 200) return uploaded
  return call(hub, actor, "POST", `/projects/${project}/branches/${encodeURIComponent(branch)}/push`, { expectedHead, head, ...extra })
}

export async function newProject(hub: { readonly url: string }, actor: string, project: string, extra: Record<string, unknown> = {}): Promise<void> {
  const made = await call(hub, actor, "POST", "/projects", { project, requestId: `make-${project}`, ...extra })
  if (made.status !== 201) throw new Error(`create ${project}: ${made.status} ${JSON.stringify(made.json)}`)
}

/** Send a file of random bytes in parts. */
export const storeLarge = (hub: { readonly url: string }, actor: string, project: string, size: number, seed: number) =>
  sendLarge<Reply>((method, path, body) => call(hub, actor, method, path, body), project, size, seed)
