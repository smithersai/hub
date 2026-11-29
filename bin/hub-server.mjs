#!/usr/bin/env node
/**
 * Local persistent Layer 1 (`@smithers/hub`) daemon.
 * Usage:
 *   smithers-hub --dir /path/to/state --port 7780 --secret <hmac-secret>
 *   smithers-hub --dir /path/to/state --port 7780 --dev-unsigned
 */
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
  assertValidAuthSecret,
  HubLive,
  MetadataStoreSqlite,
  ObjectStoreDisk,
  startNodeHubServer
} from "../dist/esm/index.js"

const args = process.argv.slice(2)
let dataDir = nodePath.join(process.cwd(), ".hub-data")
let port = 7780
let host = "127.0.0.1"
let authSecret = process.env.SMITHERS_HUB_AUTH_SECRET
let allowUnsignedDevActor = false

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--dir" && args[i + 1]) dataDir = args[++i]
  else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i])
  else if (args[i] === "--host" && args[i + 1]) host = args[++i]
  else if (args[i] === "--secret" && args[i + 1]) authSecret = args[++i]
  else if (args[i] === "--dev-unsigned") allowUnsignedDevActor = true
}

if (authSecret !== undefined) {
  assertValidAuthSecret(authSecret)
} else if (!allowUnsignedDevActor) {
  throw new Error("Refusing to start smithers-hub without --secret (min 16 bytes) or explicit --dev-unsigned")
}

const layer = HubLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ObjectStoreDisk(nodePath.join(dataDir, "objects")),
      MetadataStoreSqlite(nodePath.join(dataDir, "meta.db"))
    )
  )
)

await Effect.runPromise(
  Effect.provide(
    Effect.gen(function* () {
      const server = yield* startNodeHubServer(port, host, {
        ...(authSecret !== undefined ? { authSecret } : {}),
        allowUnsignedDevActor
      })
      process.stdout.write(`${JSON.stringify({ ready: true, url: server.url, port: server.port, dataDir })}\n`)
      yield* Effect.promise(
        () =>
          new Promise((resolve) => {
            const shutdown = () => {
              server.close().finally(resolve)
            }
            process.once("SIGINT", shutdown)
            process.once("SIGTERM", shutdown)
          })
      )
    }),
    layer
  )
)
