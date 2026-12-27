/**
 * Reproducible benchmark suite for `@smithers/hub` following evmts/benchmark-methodology:
 *   - Explicit warmup iterations before measurement
 *   - High-resolution per-sample nanosecond timing (`process.hrtime.bigint()`)
 *   - Reports min, p50, p95, p99, mean latency and throughput (ops/sec)
 *
 * Usage:
 *   pnpm run build && pnpm run bench
 *   pnpm run bench -- --smoke
 *   pnpm run bench -- --json
 */
import assert from "node:assert/strict"
import { snapshotWorkloads } from "./snapshots.ts"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
  encodeSfs1Manifest,
  decodeSfs1Manifest,
  Hub,
  HubLive,
  MetadataStoreMemory,
  ObjectStoreMemory,
  sha256Hex,
  signAuthToken,
  threeWayMergeTrees,
  verifyAuthToken,
  type TreeEntry
} from "../dist/esm/index.js"

interface BenchResult {
  readonly name: string
  readonly samples: number
  readonly warmup: number
  readonly minUs: number
  readonly p50Us: number
  readonly p95Us: number
  readonly p99Us: number
  readonly iqrUs: number
  readonly meanUs: number
  readonly opsPerSec: number
}

const args = new Set(process.argv.slice(2))
const SMOKE = args.has("--smoke")
const JSON_OUT = args.has("--json")

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

async function measure(
  name: string,
  warmup: number,
  samples: number,
  fn: (i: number) => Promise<void> | void
): Promise<BenchResult> {
  for (let i = 0; i < warmup; i++) {
    await fn(i)
  }
  const timesNs: Array<number> = new Array(samples)
  for (let i = 0; i < samples; i++) {
    const start = process.hrtime.bigint()
    await fn(i)
    const elapsed = Number(process.hrtime.bigint() - start)
    timesNs[i] = elapsed
  }
  return summarize(name, warmup, timesNs)
}

function summarize(name: string, warmup: number, timesNs: number[]): BenchResult {
  const samples = timesNs.length
  const totalNs = timesNs.reduce((a, b) => a + b, 0)
  timesNs.sort((a, b) => a - b)
  const toUs = (ns: number) => ns / 1_000
  const meanNs = totalNs / samples
  const opsPerSec = totalNs > 0 ? (samples * 1e9) / totalNs : 0
  return {
    name,
    samples,
    warmup,
    minUs: toUs(timesNs[0]!),
    p50Us: toUs(percentile(timesNs, 50)),
    p95Us: toUs(percentile(timesNs, 95)),
    p99Us: toUs(percentile(timesNs, 99)),
    iqrUs: toUs(percentile(timesNs, 75) - percentile(timesNs, 25)),
    meanUs: toUs(meanNs),
    opsPerSec
  }
}

function makePayload(size: number, seed: number): Uint8Array {
  const buf = new Uint8Array(size)
  let x = (seed >>> 0) || 0x12345678
  for (let i = 0; i < size; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    buf[i] = x & 0xff
  }
  return buf
}

async function main(): Promise<void> {
  const scale = SMOKE ? 0.15 : 1
  const n = (full: number, minSmoke = 30) => Math.max(minSmoke, Math.round(full * scale))

  const results: Array<BenchResult> = []

  for (const [name, run] of snapshotWorkloads()) {
    results.push(await measure(name, n(12, 2), n(100, 10), run))
  }

  // 1. SHA-256 blob hashing (1 KiB & 64 KiB)
  const blob1k = makePayload(1024, 1)
  const blob64k = makePayload(65_536, 2)
  let sink = ""

  results.push(
    await measure("sha256_hash_1KiB", n(200, 20), n(2_000, 150), () => {
      sink = sha256Hex(blob1k)
    })
  )

  results.push(
    await measure("sha256_hash_64KiB", n(100, 10), n(1_000, 80), () => {
      sink = sha256Hex(blob64k)
    })
  )

  // 2. Scoped blob put + authorized read (SHA-256 integrity + BlobScope CAS + ACL check)
  const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))

  const hubBench = Effect.gen(function* () {
    const hub = yield* Hub
    yield* hub.createRepo({ actor: "will", org: "smithersai", name: "bench-repo", visibility: "private" })
    yield* hub.grantRole({
      actor: "will",
      repoId: "smithersai/bench-repo",
      targetActor: "worker",
      role: "contributor"
    })

    const payloads = Array.from({ length: 64 }, (_, i) => makePayload(2048, i + 100))
    const preloadedShas: Array<string> = []
    for (const p of payloads) {
      const sha = yield* hub.putBlob("will", p)
      preloadedShas.push(sha)
    }

    // Seed initial commit with 50 files
    const seedDelta = preloadedShas.slice(0, 50).map((sha, idx) => ({
      path: `packages/mod-${idx % 5}/file-${idx}.ts`,
      op: "put" as const,
      mode: 0o100644,
      size: 2048,
      sha256: sha
    }))
    const initialCommit = yield* hub.commit({
      actor: "will",
      repoId: "smithersai/bench-repo",
      targetRef: "main",
      message: "bench: initial 50-file tree",
      delta: seedDelta
    })

    return { hub, payloads, preloadedShas, initialCommit }
  })

  const runtime = await Effect.runPromise(Effect.provide(hubBench, layer))
  const { hub, payloads, preloadedShas } = runtime

  const putWarmup = n(100, 15)
  const putSamples = n(1_000, 80)
  const firstWrite: number[] = []
  const repeatWrite: number[] = []
  for (let i = 0; i < putWarmup + putSamples; i++) {
    const fresh = makePayload(2048, 50_000 + i)
    const stored = payloads[i % payloads.length]!
    for (const isFresh of i % 2 === 0 ? [true, false] : [false, true]) {
      const payload = isFresh ? fresh : stored
      const expected = sha256Hex(payload)
      const start = process.hrtime.bigint()
      const actual = await Effect.runPromise(hub.putBlob("will", payload))
      const elapsed = Number(process.hrtime.bigint() - start)
      assert.equal(actual, expected)
      if (i >= putWarmup) (isFresh ? firstWrite : repeatWrite).push(elapsed)
    }
  }
  results.push(summarize("blob_first_put_2KiB", putWarmup, firstWrite))
  results.push(summarize("blob_repeat_put_2KiB", putWarmup, repeatWrite))

  results.push(
    await measure("blob_scoped_authorized_get_2KiB", n(150, 20), n(1_500, 100), async (i) => {
      const sha = preloadedShas[i % 50]!
      const bytes = await Effect.runPromise(hub.getBlob("worker", sha, ["smithersai/bench-repo"]))
      sink = String(bytes.byteLength)
    })
  )

  // 3. Changeset commit & tree read throughput (SFS1 encode + Git tree/commit OID + CAS ref advance)
  let commitCounter = 0
  let latestCommitId = runtime.initialCommit.commitId

  results.push(
    await measure("changeset_commit_50_file_tree_cas", n(20, 5), n(200, 30), async () => {
      const idx = commitCounter++
      const sha = preloadedShas[idx % preloadedShas.length]!
      const rec = await Effect.runPromise(
        hub.commit({
          actor: "will",
          repoId: "smithersai/bench-repo",
          targetRef: "main",
          expectedHeadCommitId: latestCommitId,
          message: `bench commit ${idx}`,
          delta: [
            {
              path: `packages/mod-${idx % 5}/file-${idx % 50}.ts`,
              op: "put",
              mode: 0o100644,
              size: payloads[idx % payloads.length]!.byteLength,
              sha256: sha
            }
          ]
        })
      )
      latestCommitId = rec.commitId
    })
  )

  results.push(
    await measure("changeset_read_tree_sfs1_decode", n(100, 15), n(1_000, 80), async () => {
      const entries = await Effect.runPromise(hub.getTree("worker", "smithersai/bench-repo", latestCommitId))
      sink = String(entries.length)
    })
  )

  // 4. SFS1 manifest codec + 3-way tree merge
  const baseEntries: Array<TreeEntry> = preloadedShas.slice(0, 50).map((sha, idx) => ({
    path: `src/pkg-${idx % 5}/m${idx}.ts`,
    kind: "file",
    mode: 0o100644,
    size: 2048,
    sha256: sha
  }))
  const encodedTree = encodeSfs1Manifest(baseEntries)
  const oursEntries = baseEntries.map((e, i) => (i === 3 ? { ...e, sha256: preloadedShas[55]! } : e))
  const theirsEntries = baseEntries.map((e, i) => (i === 42 ? { ...e, sha256: preloadedShas[56]! } : e))

  assert.deepEqual(encodeSfs1Manifest(decodeSfs1Manifest(encodedTree)), encodedTree)
  const expectedMerge = baseEntries.map((entry, i) => i === 3 ? oursEntries[i]! : i === 42 ? theirsEntries[i]! : entry)
  const parity = threeWayMergeTrees(baseEntries, oursEntries, theirsEntries)
  assert.deepEqual(parity.conflicts, [])
  assert.equal(parity.ok, true)
  assert.deepEqual(encodeSfs1Manifest(parity.merged), encodeSfs1Manifest(expectedMerge))

  results.push(
    await measure("sfs1_manifest_encode_decode_50", n(100, 15), n(1_000, 80), () => {
      const bin = encodeSfs1Manifest(baseEntries)
      const dec = decodeSfs1Manifest(bin)
      sink = String(dec.length + encodedTree.byteLength)
    })
  )

  results.push(
    await measure("three_way_merge_50_entries", n(100, 15), n(1_000, 80), () => {
      const merged = threeWayMergeTrees(baseEntries, oursEntries, theirsEntries)
      sink = String(merged.merged.length)
    })
  )

  // 5. Concurrent principal checks (HMAC-SHA256 sign/verify + 16-way concurrent ref & blob ACL checks)
  const secret = "bench-signing-secret-0123456789abcdef"
  const now = 1_760_000_000_000
  const signedTokens = Array.from({ length: 16 }, (_, i) =>
    signAuthToken(secret, {
      actor: i % 2 === 0 ? "will" : "worker",
      iatMs: now,
      expMs: now + 3_600_000,
      repos: ["smithersai/bench-repo"]
    })
  )

  results.push(
    await measure("auth_token_hmac_verify", n(200, 20), n(2_000, 150), (i) => {
      const res = verifyAuthToken(secret, signedTokens[i % signedTokens.length]!, now + 1000)
      if (!res.ok) throw new Error("unexpected auth verify failure")
      sink = res.payload.actor
    })
  )

  results.push(
    await measure("concurrent_principal_checks_16x", n(30, 8), n(300, 35), async (i) => {
      const sha = preloadedShas[i % 50]!
      const checks = Array.from({ length: 16 }, (_, k) => {
        const tok = signedTokens[k]!
        const verified = verifyAuthToken(secret, tok, now + 1000)
        if (!verified.ok) throw new Error("auth failed")
        return Effect.all([
          hub.resolveRef(verified.payload.actor, "smithersai/bench-repo", "main"),
          hub.getBlob(verified.payload.actor, sha, verified.payload.repos)
        ])
      })
      const out = await Effect.runPromise(Effect.all(checks, { concurrency: "unbounded" }))
      sink = String(out.length)
    })
  )

  if (sink.length === 0) {
    throw new Error("benchmark sink unexpectedly empty")
  }

  if (JSON_OUT) {
    process.stdout.write(
      `${JSON.stringify(
        {
          suite: "@smithers/hub",
          mode: SMOKE ? "smoke" : "full",
          node: process.version,
          platform: `${process.platform}-${process.arch}`,
          results
        },
        null,
        2
      )}\n`
    )
    return
  }

  process.stdout.write(
    `\n@smithers/hub benchmarks (${SMOKE ? "smoke" : "full"}, node ${process.version}, ${process.platform}-${process.arch})\n`
  )
  process.stdout.write(`${"-".repeat(102)}\n`)
  process.stdout.write(
    `${"Benchmark".padEnd(36)} ${"Samples".padStart(7)} ${"p50 (us)".padStart(11)} ${"p95 (us)".padStart(11)} ${"p99 (us)".padStart(11)} ${"IQR (us)".padStart(11)} ${"ops/sec".padStart(14)}\n`
  )
  process.stdout.write(`${"-".repeat(102)}\n`)
  for (const r of results) {
    process.stdout.write(
      `${r.name.padEnd(36)} ${String(r.samples).padStart(7)} ${r.p50Us.toFixed(1).padStart(11)} ${r.p95Us.toFixed(1).padStart(11)} ${r.p99Us.toFixed(1).padStart(11)} ${r.iqrUs.toFixed(1).padStart(11)} ${Math.round(r.opsPerSec).toLocaleString("en-US").padStart(14)}\n`
    )
  }
  process.stdout.write(`${"-".repeat(102)}\n`)
}

await main()
