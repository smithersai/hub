#!/usr/bin/env node
/**
 * Local persistent Layer 1 (`@smithers/hub`) daemon.
 * Usage:
 *   smithers-hub --dir /path/to/state --port 7780 --secret <hmac-secret>
 *   smithers-hub --dir /path/to/state --port 7780 --dev-unsigned
 */
import { requestLogger } from "../dist/esm/internal/nodeHttpObservation.js"
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
  assertValidAuthSecret,
  HubFsLive,
  HubLive,
  MetadataStoreSqlite,
  ObjectStoreDisk,
  PackStoreDisk,
  startNodeHubServer
} from "../dist/esm/index.js"

const args = process.argv.slice(2)
let dataDir = nodePath.join(process.cwd(), ".hub-data")
let port = 7780
let host = "127.0.0.1"
let authSecret = process.env.SMITHERS_HUB_AUTH_SECRET
let requestLog = false
let allowUnsignedDevActor = false

function printUsage() {
  process.stdout.write(
    [
      "Usage: smithers-hub [options]",
      "",
      "Options:",
      "  --dir <path>      State directory for objects/, packs/ and meta.db (default: ./.hub-data)",
      "  --port <number>   TCP port to bind, 0 for ephemeral (default: 7780)",
      "  --host <addr>     Bind address (default: 127.0.0.1)",
      "  --secret <value>  HMAC-SHA256 signing secret, min 16 bytes (or SMITHERS_HUB_AUTH_SECRET)",
      "  --dev-unsigned    Allow unsigned x-smithers-actor header (local dev/tests only)",
      "  --request-log     Write bounded JSON request summaries to stderr",
      "  -h, --help        Show this help message",
      ""
    ].join("\n")
  )
}

function requireFlagValue(flag, index) {
  const value = args[index + 1]
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`)
  }
  return value
}

for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === "-h" || arg === "--help") {
    printUsage()
    process.exit(0)
  } else if (arg === "--dir") {
    dataDir = requireFlagValue(arg, i++)
  } else if (arg === "--port") {
    const raw = requireFlagValue(arg, i++)
    port = Number(raw)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port "${raw}": expected an integer between 0 and 65535`)
    }
  } else if (arg === "--host") {
    host = requireFlagValue(arg, i++)
  } else if (arg === "--secret") {
    authSecret = requireFlagValue(arg, i++)
  } else if (arg === "--request-log") {
    requestLog = true
  } else if (arg === "--dev-unsigned") {
    allowUnsignedDevActor = true
  } else {
    throw new Error(`Unknown option: ${arg}`)
  }
}

if (authSecret !== undefined) {
  assertValidAuthSecret(authSecret)
} else if (!allowUnsignedDevActor) {
  throw new Error("Refusing to start smithers-hub without --secret (min 16 bytes) or explicit --dev-unsigned")
}

const metadata = MetadataStoreSqlite(nodePath.join(dataDir, "meta.db"))
const layer = Layer.mergeAll(HubLive, HubFsLive()).pipe(
  Layer.provide(
    Layer.mergeAll(
      ObjectStoreDisk(nodePath.join(dataDir, "objects")),
      PackStoreDisk(nodePath.join(dataDir, "packs")),
      metadata
    )
  )
)

await Effect.runPromise(
  Effect.provide(
    Effect.gen(function* () {
      const server = yield* startNodeHubServer(port, host, {
        ...(authSecret !== undefined ? { authSecret } : {}),
        ...(requestLog ? { onRequestComplete: requestLogger(process.stderr) } : {}),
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
