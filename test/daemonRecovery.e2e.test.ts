import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterEach, expect, it } from "vitest"
import { Hub, HubLive, MetadataStoreSqlite, ObjectStoreDisk } from "../src/index.ts"
import { removeTempDirs, SECRET, tempDir, token } from "./support/fsHarness.ts"
import { rng } from "./support/random.ts"

const bin = fileURLToPath(new URL("../bin/hub-server.mjs", import.meta.url))
const actor = "ada"
const repoId = "studio/docs"
const rounds = 8
const seed = Number(process.env["FUZZ_SEED"] ?? process.env["HUB_FUZZ_SEED"] ?? 20261227)

afterEach(removeTempDirs)

// Follow the documented setup for a snapshot repository, then close the
// library's database handle before starting the packaged daemon.
async function seedRepository(dir: string) {
  const stores = Layer.mergeAll(ObjectStoreDisk(join(dir, "objects")), MetadataStoreSqlite(join(dir, "meta.db")))
  await Effect.runPromise(Effect.provide(
    Effect.gen(function* () {
      const hub = yield* Hub
      yield* hub.createRepo({ actor, org: "studio", name: "docs", visibility: "private" })
    }),
    HubLive.pipe(Layer.provide(stores))
  ))
}

async function daemon<A>(dir: string, signal: "SIGKILL" | "SIGTERM", use: (url: string) => Promise<A>,
  diagnostics?: { requestLog: boolean; stderr: string; stdout: string[] }
): Promise<A> {
  const child = spawn(process.execPath, [bin, "--dir", dir, "--host", "127.0.0.1", "--port", "0", ...(diagnostics?.requestLog ? ["--request-log"] : [])], {
    env: { SMITHERS_HUB_AUTH_SECRET: SECRET },
    stdio: ["ignore", "pipe", "pipe"]
  })
  const lines = createInterface({ input: child.stdout })
  if (diagnostics) lines.on("line", line => diagnostics.stdout.push(line))
  let errors = ""
  child.stderr.on("data", chunk => { errors += chunk })
  const closed = once(child, "close")
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10_000) }),
      closed.then(() => { throw new Error(`Daemon exited before readiness: ${errors}`) })
    ])
    const ready = JSON.parse(line) as { url: string; port: number }
    expect(ready).toMatchObject({ ready: true, dataDir: dir, url: `http://127.0.0.1:${ready.port}` })
    expect(ready.port).toBeGreaterThan(0)
    const result = await use(ready.url)
    child.kill(signal)
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000)
    try {
      expect(await closed, errors).toEqual(signal === "SIGKILL" ? [null, signal] : [0, null])
    } finally {
      clearTimeout(timeout)
    }
    if (diagnostics) diagnostics.stderr = errors
    return result
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await closed
  }
}

function request(url: string, path: string, method = "GET", body?: string | Uint8Array<ArrayBuffer>) {
  return fetch(`${url}/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token(actor)}` },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(5_000)
  })
}

it.each([false, true])("keeps readiness on stdout and logs only bounded summaries (requestLog=%s)", async requestLog => {
  const diagnostics = { requestLog, stderr: "", stdout: [] }
  await daemon(tempDir(), "SIGTERM", async url => {
    const response = await request(url, "health?private=do-not-log")
    expect(await response.json()).toMatchObject({ ok: true })
  }, diagnostics)
  expect(diagnostics.stdout).toHaveLength(1)
  expect(diagnostics.stderr).not.toContain("do-not-log")
  expect(diagnostics.stderr).not.toContain(SECRET)
  const records = diagnostics.stderr.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
  expect(records).toStrictEqual(requestLog ? [{
    event: "hub.request", method: "GET", route: "health", status: 200,
    durationMs: expect.any(Number), outcome: "finished", dropped: 0
  }] : [])
})

async function readCheckpoint(url: string) {
  const response = await request(url, "sandboxes/draft")
  expect(response.status).toBe(200)
  return response.json()
}

const save = (url: string, expectedGeneration: number, overlay: ReadonlyArray<unknown>) =>
  request(url, "sandboxes/draft/overlay", "PUT", JSON.stringify({ expectedGeneration, overlay }))

it(`recovers the sole winning checkpoint after hard and clean stops (seed ${seed})`, async () => {
  expect(Number.isSafeInteger(seed)).toBe(true)
  const dir = tempDir()
  await seedRepository(dir)
  const random = rng(seed)
  const bytes = Uint8Array.from({ length: 4097 }, () => random.int(256))

  const { checkpoint, sha256 } = await daemon(dir, "SIGKILL", async (url) => {
    const created = await request(url, "sandboxes", "POST", JSON.stringify({
      sandboxId: "draft", mounts: [{ repoId, ref: "main" }]
    }))
    expect(created.status).toBe(201)
    let current = await created.json()
    expect(current).toMatchObject({ generation: 1, overlay: [] })
    const upload = await request(url, "blobs/auto", "PUT", bytes)
    expect(upload.status).toBe(201)
    const blob = await upload.json() as { sha256: string; size: number }
    expect(blob.size).toBe(bytes.length)
    const file = { repoId, op: "put", path: "payload.bin", sha256: blob.sha256 }

    for (let generation = 1; generation <= rounds; generation++) {
      const invalid = { repoId, path: "bad", op: "mkdir", mode: random.pick([-1, 0.5, 2 ** 32]) }
      const bad = await save(url, generation, random.int(2) ? [file, invalid] : [invalid, file])
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ tag: "HubInvalidInputError" })
      expect(await readCheckpoint(url)).toEqual(current)

      const contenders = Array.from({ length: 2 + random.int(4) }, (_, index) => ({
        repoId, op: "mkdir", path: `draft-${generation}-${index}`, mode: random.int(512)
      }))
      const results = await Promise.all(contenders.map(async folder => {
        const response = await save(url, generation, [folder, file])
        return { folder, status: response.status, value: await response.json() }
      }))
      const winners = results.filter(result => result.status === 200)
      expect(winners).toHaveLength(1)
      for (const rejected of results.filter(result => result.status !== 200)) {
        expect(rejected.status).toBe(409)
        expect(rejected.value).toMatchObject({ tag: "HubConflictError" })
      }
      const winner = winners[0]!
      current = winner.value
      expect(current).toMatchObject({
        generation: generation + 1,
        overlay: [{ ...winner.folder, kind: "dir" }, { ...file, kind: "file", size: bytes.length }]
      })
      // Leave the final read for the next process, after the abrupt stop.
      if (generation < rounds) expect(await readCheckpoint(url)).toEqual(current)
    }
    return { checkpoint: current, sha256: blob.sha256 }
  })

  await daemon(dir, "SIGTERM", async (url) => {
    expect(await readCheckpoint(url)).toEqual(checkpoint)
    const download = await request(url, `blobs/${sha256}`)
    expect(download.status).toBe(200)
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes)
    const stale = await save(url, rounds, [])
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ tag: "HubConflictError" })
    expect(await readCheckpoint(url)).toEqual(checkpoint)
    const cleared = await save(url, rounds + 1, [])
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toMatchObject({ generation: rounds + 2, overlay: [] })
  })

  await daemon(dir, "SIGTERM", async url => {
    expect(await readCheckpoint(url)).toMatchObject({ generation: rounds + 2, overlay: [] })
  })
})
