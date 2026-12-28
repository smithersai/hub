import type { ServerResponse } from "node:http"

/** Only bounded labels and response measurements leave the Node adapter. */
export interface NodeHubRequestEvent {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS" | "OTHER"
  readonly route: "health" | "fs" | "git" | "hub" | "other"
  /** Null if the connection closed before the server sent headers. */
  readonly status: number | null
  readonly durationMs: number
  readonly outcome: "finished" | "interrupted"
}

function methodLabel(method: string | undefined): NodeHubRequestEvent["method"] {
  switch (method) {
    case "GET":
    case "HEAD":
    case "POST":
    case "PUT":
    case "DELETE":
    case "PATCH":
    case "OPTIONS":
      return method
    default:
      return "OTHER"
  }
}

// Match literal route families without parsing, decoding or retaining any client-supplied segment.
function routeLabel(target = ""): NodeHubRequestEvent["route"] {
  if (/^\/v1\/health([/?#]|$)/.test(target)) return "health"
  if (/^\/v1\/fs([/?#]|$)/.test(target)) return "fs"
  if (/^\/v1\/git([/?#]|$)/.test(target)) return "git"
  if (/^\/v1\/(stores|repos|blobs|sandboxes)([/?#]|$)/.test(target)) return "hub"
  return "other"
}

export function observeNodeResponse(
  res: ServerResponse,
  verb: string | undefined,
  target: string | undefined,
  observe: (event: NodeHubRequestEvent) => void
): void {
  const start = performance.now()
  const method = methodLabel(verb)
  const route = routeLabel(target)
  const finish = () => complete("finished")
  const close = () => complete("interrupted")
  function complete(outcome: NodeHubRequestEvent["outcome"]): void {
    // A normal response emits both finish and close. Only the first signal counts.
    res.off("finish", finish)
    res.off("close", close)
    const status = res.headersSent ? res.statusCode : null
    const durationMs = Math.max(0, performance.now() - start)
    const event = { method, route, status, durationMs, outcome }
    // An observer may throw or return a rejected promise. Its error could itself contain sensitive data.
    void Promise.resolve().then(() => observe(event)).catch(() => undefined)
  }
  res.once("finish", finish)
  res.once("close", close)
}

/** A slow or closed stderr must never create an unbounded queue of request records. */
export function requestLogger(stream: import("node:stream").Writable): (event: NodeHubRequestEvent) => void {
  let dropped = 0
  let failed = false
  stream.on("error", () => { failed = true })
  return ({ method, route, status, durationMs, outcome }) => {
    if (failed || !stream.writable) return
    if (stream.writableNeedDrain) {
      dropped++
      return
    }
    const record = { event: "hub.request", method, route, status, durationMs, outcome, dropped }
    stream.write(JSON.stringify(record) + "\n")
    dropped = 0
  }
}
