/**
 * The Hub inside workerd, the open-source Workers runtime, with real SQLite-backed
 * Durable Objects and workerd's own R2, both on disk. It proves the code runs there. It does
 * not enforce Cloudflare's memory or CPU limits, so it says nothing about capacity.
 */
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import * as nodeFs from "node:fs"
import { createRequire } from "node:module"
import * as nodePath from "node:path"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { build } from "vite"
import type { FsLimits } from "../../src/index.ts"
import { tempDir } from "./fsHarness.ts"

const root = nodePath.resolve(import.meta.dirname, "../..")
// The native program. `node_modules/.bin/workerd` is a script that starts it, and a kill stops only the script.
const workerd: string = createRequire(import.meta.url)("workerd").default
// Beside `node_modules`, so imports resolve, and apart from `dist`, which other suites run.
const compiled = nodePath.join(root, "node_modules/.cache/hub-workerd")

/**
 * `test/` paths are this file's own: the trusted calls, and what each object stores. The rest is
 * exactly what a deployment writes.
 */
const source = (settings: Record<string, unknown>) => `
import { DurableObject } from "cloudflare:workers"
import { makeAccountObject, makeDirectoryObject, makeHubAdmin, routeHubRequest } from ${JSON.stringify(nodePath.join(compiled, "CloudflareObjects.js"))}
const settings = ${JSON.stringify(settings)}
const full = (env) => ({ HUB_ACCOUNTS: env.HUB_ACCOUNTS, HUB_DIRECTORY: env.HUB_DIRECTORY, PACK_BUCKET: env.BUCKET, OBJECT_STORE_BUCKET: env.BUCKET, HUB_AUTH_SECRET: env.SECRET, ...settings })
class Inspected extends DurableObject {
  rows() {
    const sql = this.ctx.storage.sql
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'hub_kv'").toArray().length === 0) return []
    return sql.exec("SELECT ns, k FROM hub_kv ORDER BY ns, k").toArray().map((r) => r.ns + " " + r.k)
  }
}
export class HubAccount extends Inspected {
  // Stored bytes stop being new only after a day, which no test waits for.
  age() { this.ctx.storage.sql.exec("UPDATE hub_kv SET v = json_set(v, '$.at', 1) WHERE ns IN ('fs_object', 'fs_pack')") }
  constructor(ctx, env) {
    super(ctx, env)
    this.hub = makeAccountObject(ctx.storage, full(env))
  }
  fetch(request) { return this.hub.fetch(request) }
  alarm() { return this.hub.alarm() }
}
export class HubDirectory extends Inspected {
  constructor(ctx, env) {
    super(ctx, env)
    this.hub = makeDirectoryObject(ctx.storage, full(env))
  }
  fetch(request) { return this.hub.fetch(request) }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/test/")) return routeHubRequest(full(env), request)
    const [, , call, ...args] = url.pathname.split("/")
    try {
      if (call === "rows") {
        const ns = args[0] === "directory" ? env.HUB_DIRECTORY : env.HUB_ACCOUNTS
        return Response.json(await ns.get(ns.idFromName(args[1] ?? "directory")).rows())
      }
      if (call === "age") return Response.json(await env.HUB_ACCOUNTS.get(env.HUB_ACCOUNTS.idFromName(args[0])).age() ?? null)
      if (call === "packs") return Response.json((await env.BUCKET.list({ prefix: "packs/" + args[0] + "/" })).objects.length)
      await makeHubAdmin(full(env))[call](...args)
      return Response.json(null)
    } catch (e) {
      return Response.json({ error: e.code ?? String(e) }, { status: 500 })
    }
  }
}
`

export interface MemoryWatch {
  /**
   * Stop, and answer the bytes in use at the start and at the highest sample. Garbage not yet
   * collected counts, so the truth is lower.
   * A sample is taken only while the isolate waits for something: a peak inside one computation is not seen.
   */
  stop(): Promise<{ readonly idle: number; readonly peak: number; readonly samples: number }>
}

/** What Cloudflare's 128 MB is about: one isolate's heap and buffers, as V8's inspector reports them. */
async function watchMemory(address: string): Promise<MemoryWatch> {
  const socket = new WebSocket(address)
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve)
    socket.addEventListener("error", reject)
  })
  const waiting = new Map<number, (result: Record<string, number>) => void>()
  socket.addEventListener("message", (event) => {
    const reply = JSON.parse(String(event.data)) as { readonly id?: number; readonly result?: Record<string, number> }
    if (reply.id !== undefined) waiting.get(reply.id)?.(reply.result ?? {})
    waiting.delete(reply.id ?? -1)
  })
  let id = 0
  const ask = (method: string): Promise<Record<string, number>> =>
    new Promise((resolve) => {
      waiting.set(++id, resolve)
      socket.send(JSON.stringify({ id, method }))
    })
  const samples: Array<number> = []
  const sample = async (): Promise<number> => {
    const usage = await ask("Runtime.getHeapUsage")
    if (usage["usedSize"] === undefined || usage["backingStorageSize"] === undefined) throw new Error(`no usage: ${JSON.stringify(usage)}`)
    const bytes = usage["usedSize"] + (usage["embedderHeapUsedSize"] ?? 0) + usage["backingStorageSize"]
    samples.push(bytes)
    return bytes
  }
  await sample()
  let on = true
  const loop = (async () => {
    while (on) {
      await sample()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })()
  return {
    stop: async () => {
      on = false
      await loop
      socket.close()
      return { idle: samples[0]!, peak: Math.max(...samples), samples: samples.length }
    }
  }
}

/** Run `wrangler.json` of `dir` on free local ports, and keep what it stores in `dir`. */
async function serve(dir: string): Promise<{ readonly url: string; readonly inspector: string; close(): Promise<void> }> {
  // R2 needs `--experimental`. Descriptor 3 says, one JSON line each, which ports workerd got.
  const args = ["serve", "wrangler.json", "--experimental", "--data-dir=state", "--socket-addr=http=127.0.0.1:0", "--inspector-addr=127.0.0.1:0", "--control-fd=3"]
  const child = spawn(workerd, args, { cwd: dir, stdio: ["ignore", "inherit", "inherit", "pipe"] })
  const kill = (): void => void child.kill("SIGKILL")
  process.once("exit", kill)
  const exited = once(child, "exit").finally(() => process.off("exit", kill))
  const failed = exited.then(([code, signal]): never => {
    throw new Error(`workerd stopped before it was ready: ${code ?? signal}`)
  })
  const ready = async (): Promise<{ readonly url: string; readonly inspector: string }> => {
    const ports = new Map<string, number>()
    for await (const line of createInterface({ input: child.stdio[3] as Readable })) {
      const said = JSON.parse(line) as { readonly event: string; readonly port: number }
      ports.set(said.event, said.port)
      const [http, inspector] = [ports.get("listen"), ports.get("listen-inspector")]
      if (http !== undefined && inspector !== undefined) return { url: `http://127.0.0.1:${http}`, inspector: `http://127.0.0.1:${inspector}` }
    }
    return failed
  }
  const close = async (): Promise<void> => {
    kill()
    await exited
  }
  return { ...(await Promise.race([ready(), failed])), close }
}

export async function startWorkerd(secret: string, settings: { readonly FS_LIMITS?: Partial<FsLimits>; readonly COLLECT_EVERY_MS?: number } = {}): Promise<{ readonly url: string; memory(): Promise<MemoryWatch>; close(): Promise<void> }> {
  execFileSync(nodePath.join(root, "node_modules/.bin/vibelang"), ["-p", "tsconfig.json", "--outDir", compiled], { cwd: root })
  const dir = tempDir()
  nodeFs.writeFileSync(nodePath.join(dir, "entry.js"), source(settings))
  await build({
    root: dir,
    configFile: false,
    logLevel: "warn",
    ssr: { target: "webworker", noExternal: true, resolve: { conditions: ["workerd", "worker", "import"] } },
    build: {
      ssr: "entry.js",
      outDir: "bundle",
      emptyOutDir: false,
      minify: false,
      target: "esnext",
      rolldownOptions: { external: [/^(cloudflare|node):/], output: { entryFileNames: "worker.js", codeSplitting: false } }
    }
  })
  nodeFs.writeFileSync(nodePath.join(dir, "wrangler.json"), JSON.stringify({
    name: "hub",
    main: "bundle/worker.js",
    no_bundle: true,
    // From 2026-08-04 on, a compatibility date includes `nodejs_compat`.
    compatibility_date: "2026-10-01",
    vars: { SECRET: secret },
    durable_objects: { bindings: [{ name: "HUB_ACCOUNTS", class_name: "HubAccount" }, { name: "HUB_DIRECTORY", class_name: "HubDirectory" }] },
    exports: { HubAccount: { type: "durable-object", storage: "sqlite" }, HubDirectory: { type: "durable-object", storage: "sqlite" } },
    r2_buckets: [{ binding: "BUCKET", bucket_name: "packs" }]
  }))
  const server = await serve(dir)
  const targets = (await (await fetch(`${server.inspector}/json`)).json()) as Array<{ readonly id: string; readonly webSocketDebuggerUrl: string }>
  const target = targets.find((t) => t.id === "hub")
  if (target === undefined) throw new Error(`no isolate called hub: ${JSON.stringify(targets)}`)
  return {
    url: server.url,
    memory: () => watchMemory(target.webSocketDebuggerUrl),
    close: server.close
  }
}
