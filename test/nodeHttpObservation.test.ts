import { once } from "node:events"
import { createServer } from "node:http"
import { Writable } from "node:stream"
import { observeNodeResponse, requestLogger } from "../src/internal/nodeHttpObservation.ts"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it } from "vitest"
import { Hub, HubLive, MetadataStoreMemory, type NodeHubRequestEvent, ObjectStoreMemory, startNodeHubServer } from "../src/index.ts"

async function listen(onRequestComplete: (event: NodeHubRequestEvent) => void, overrides: Partial<Effect.Success<typeof Hub>> = {}) {
  const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))
  const hub = await Effect.runPromise(Effect.provide(Hub, layer))
  const server = startNodeHubServer(0, "127.0.0.1", { maxBodyBytes: 1, onRequestComplete })
  return Effect.runPromise(Effect.provideService(server, Hub, { ...hub, ...overrides }))
}

it("reports only bounded labels and measurements once per response, including early refusals", async () => {
  const events: NodeHubRequestEvent[] = []
  const server = await listen((event) => events.push(event))
  try {
    const health = await fetch(server.url + "/v1/health?probe=sample", { headers: { "x-test": "sample" } })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })
    for (const [method, path] of [
      ["POST", "/v1/repos/team/project/commits"],
      ["POST", "/v1/fs/projects/team/project/packs"],
      ["POST", "/v1/git/team/project.git/git-receive-pack"],
      ["PROPFIND", "/v1/fs-extra/sample"]
    ] as const) {
      const response = await fetch(server.url + path, { method, body: "sample", headers: { connection: "close" } })
      expect(response.status).toBe(413)
      expect(await response.json()).toEqual({ error: "payload_too_large" })
    }
  } finally {
    await server.close()
  }
  const finished = { outcome: "finished", durationMs: expect.any(Number) }
  expect(events).toStrictEqual([
    { ...finished, method: "GET", route: "health", status: 200 },
    { ...finished, method: "POST", route: "hub", status: 413 },
    { ...finished, method: "POST", route: "fs", status: 413 },
    { ...finished, method: "POST", route: "git", status: 413 },
    { ...finished, method: "OTHER", route: "other", status: 413 }
  ])
  for (const { durationMs } of events) {
    expect(Number.isFinite(durationMs)).toBe(true)
    expect(durationMs).toBeGreaterThanOrEqual(0)
  }
})

it("reports an interruption without a status when the client leaves before headers", async () => {
  const events: NodeHubRequestEvent[] = []
  const client = new AbortController()
  const gate = Deferred.makeUnsafe<void>()
  const server = await listen((event) => events.push(event), {
    readPackageStore() {
      // The request has arrived. Hold the reply until the server has seen the disconnect.
      client.abort()
      return Effect.as(Deferred.await(gate), { bytes: new Uint8Array(), mutable: true })
    }
  })
  try {
    await expect(fetch(server.url + "/v1/stores/pnpm/latest/tree.sfs1", { signal: client.signal })).rejects.toMatchObject({ name: "AbortError" })
    await expect.poll(() => events.length).toBe(1)
  } finally {
    Effect.runSync(Deferred.succeed(gate, undefined))
    await server.close()
  }
  expect(events).toStrictEqual([{ method: "GET", route: "hub", status: null, outcome: "interrupted", durationMs: expect.any(Number) }])
})

it("retains the sent status when the client disconnects during a streamed response", async () => {
  const events: NodeHubRequestEvent[] = []
  const server = createServer((req, res) => {
    observeNodeResponse(res, req.method, req.url, event => events.push(event))
    res.writeHead(200)
    res.write("first chunk")
  })
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("missing loopback address")
    const client = new AbortController()
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/fs/projects`, { signal: client.signal })
    expect(response.status).toBe(200)
    client.abort()
    await expect.poll(() => events.length).toBe(1)
  } finally {
    const closed = once(server, "close")
    server.close()
    server.closeAllConnections()
    await closed
  }
  expect(events).toStrictEqual([{
    method: "GET", route: "fs", status: 200, outcome: "interrupted", durationMs: expect.any(Number)
  }])
})

it("continues serving while an observer throws, rejects or stays pending", async () => {
  let calls = 0
  const server = await listen(() => {
    calls++
    if (calls === 1) throw new Error("observer failed")
    if (calls === 2) return Promise.reject(new Error("observer rejected"))
    return new Promise<void>(() => {})
  })
  try {
    for (let i = 0; i < 4; i++) {
      const response = await fetch(server.url + "/v1/health")
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ ok: true })
    }
  } finally {
    await server.close()
  }
  expect(calls).toBe(4)
})

it("counts dropped records during backpressure and stops logging after a sink error", async () => {
  const writes: string[] = []
  let release: () => void = () => {}
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      writes.push(chunk.toString())
      release = callback
    }
  })
  const log = requestLogger(sink)
  const event = { method: "GET", route: "fs", status: 200, durationMs: 0.5, outcome: "interrupted" } as const
  for (let i = 0; i < 4; i++) log(event)
  expect(writes).toHaveLength(1)
  const drained = once(sink, "drain")
  release()
  await drained
  log(event)
  release()
  sink.emit("error", new Error("closed"))
  log(event)
  expect(writes.map(line => JSON.parse(line))).toStrictEqual([
    { ...event, event: "hub.request", dropped: 0 },
    { ...event, event: "hub.request", dropped: 3 }
  ])
})
