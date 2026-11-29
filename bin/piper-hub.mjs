#!/usr/bin/env node
/**
 * Local persistent Layer 1 (Piper) Hub daemon.
 * Usage: node bin/piper-hub.mjs --dir /path/to/state --port 7780
 */
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
  MetadataStoreSqlite,
  ObjectStoreDisk,
  PiperLive,
  startNodePiperServer
} from "../dist/esm/index.js"

const args = process.argv.slice(2)
let dataDir = nodePath.join(process.cwd(), ".piper-data")
let port = 7780
let host = "127.0.0.1"

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--dir" && args[i + 1]) dataDir = args[++i]
  else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i])
  else if (args[i] === "--host" && args[i + 1]) host = args[++i]
}

const layer = PiperLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ObjectStoreDisk(nodePath.join(dataDir, "objects")),
      MetadataStoreSqlite(nodePath.join(dataDir, "meta.db"))
    )
  )
)

const server = await Effect.runPromise(Effect.provide(startNodePiperServer(port, host), layer))
process.stdout.write(`${JSON.stringify({ ready: true, url: server.url, port: server.port, dataDir })}\n`)

const shutdown = async () => {
  await server.close()
  process.exit(0)
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
