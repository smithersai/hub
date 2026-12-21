/**
 * The Hub inside workerd, the open-source Workers runtime, with a real SQLite-backed
 * Durable Object and Miniflare's R2. It proves the code runs there. It does not enforce
 * Cloudflare's memory or CPU limits, so it says nothing about capacity.
 */
import { execFileSync } from "node:child_process"
import * as nodePath from "node:path"
import { build } from "esbuild"
import { Miniflare } from "miniflare"

const root = nodePath.resolve(import.meta.dirname, "../..")
// Beside `node_modules`, so imports resolve, and apart from `dist`, which other suites run.
const compiled = nodePath.join(root, "node_modules/.cache/hub-workerd")

const source = `
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { handleCloudflareHubRequest } from ${JSON.stringify(nodePath.join(compiled, "CloudflareWorker.js"))}
import { makeDurableSqlExecutor } from ${JSON.stringify(nodePath.join(compiled, "internal/doSqlite.js"))}
export class HubObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.hub = { METADATA_SQL: makeDurableSqlExecutor(ctx.storage), OBJECT_STORE_BUCKET: env.BUCKET, PACK_BUCKET: env.BUCKET, HUB_AUTH_SECRET: env.SECRET }
  }
  fetch(request) {
    return Effect.runPromise(handleCloudflareHubRequest(this.hub, request))
  }
}
export default { fetch: (request, env) => env.HUB.get(env.HUB.idFromName("hub")).fetch(request) }
`

export async function startWorkerd(secret: string): Promise<{ readonly url: string; close(): Promise<void> }> {
  execFileSync(nodePath.join(root, "node_modules/.bin/vibelang"), ["-p", "tsconfig.json", "--outDir", compiled], { cwd: root })
  const bundle = await build({
    stdin: { contents: source, resolveDir: root, loader: "js" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["workerd", "worker", "import"],
    external: ["cloudflare:*", "node:*"]
  })
  const miniflare = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    workers: [{
      config: {
        name: "hub",
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0]!.text } } },
        env: {
          HUB: { type: "durable-object", worker: "hub", exportName: "HubObject" },
          BUCKET: { type: "r2", name: "packs" },
          SECRET: { type: "text", value: secret }
        },
        exports: { HubObject: { type: "durable-object", storage: "sqlite" } }
      }
    }]
  })
  const url = await miniflare.ready
  return { url: url.toString().replace(/\/$/, ""), close: () => miniflare.dispose() }
}
