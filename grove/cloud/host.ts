// A single, explicitly provisioned project. Never use the preview's SQLite
// volume as authority. Every request starts from a verified push log.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { assertValidAuthSecret, verifyAuthToken } from "../../src/Auth.ts"
import { GitPushLog, type RefUpdate, type Snapshot } from "./log.ts"

const MiB = 1024 * 1024
const limit = 32 * MiB

// Do not inherit credentials, global hooks, alternate object directories,
// redirects, or the operator's Git configuration into the Git processes.
function git(dir: string, args: string[], input: Uint8Array | string = "", extra: Record<string, string> = {}): Buffer {
  return execFileSync("git", args, {
    cwd: dir, input, timeout: 60_000, maxBuffer: 64 * MiB, stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env["PATH"] ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", ...extra,
    },
  })
}

function branches(dir: string): Map<string, string> {
  const listing = git(dir, ["for-each-ref", "--format=%(objectname) %(refname)"])
  const refs = new Map<string, string>()
  for (const line of new TextDecoder("utf-8", { fatal: true }).decode(listing).split("\n")) {
    if (!line) continue
    const name = line.slice(41)
    if (!name.startsWith("refs/heads/")) throw Error("only branches are supported")
    refs.set(name, line.slice(0, 40))
  }
  return refs
}

/** The directory belongs only to this callback. No stale fallback on a failed read. */
export async function withGitSnapshot<T>(
  log: GitPushLog, use: (dir: string, snapshot: Snapshot) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "hub-request-"))
  try {
    git(dir, ["init", "--bare", "--quiet", "--template=", "--initial-branch=main", "--object-format=sha1"])
    let verified: Snapshot | undefined
    await log.hydrate({
      cursor: null,
      async ingest(_pack, load) {
        git(dir, ["index-pack", "--stdin", "--fix-thin", "--strict", "--threads=1"], await load())
      },
      async publish(snapshot) {
        const ops = []
        for (const [ref, oid] of snapshot.refs) {
          if (!ref.startsWith("refs/heads/")) throw Error("expected branches only")
          ops.push(`create ${ref} ${oid}\n`)
        }
        git(dir, ["update-ref", "--stdin"], ops.join(""))
        git(dir, ["fsck", "--strict", "--no-reflogs", "--no-dangling"])
        const actual = branches(dir)
        if (actual.size !== snapshot.refs.size || [...actual].some(([ref, oid]) => snapshot.refs.get(ref) !== oid)) {
          throw Error("ref replay mismatch")
        }
        verified = snapshot
      },
    })
    if (!verified) throw Error("log was not verified")
    return await use(dir, verified)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function publish(log: GitPushLog, dir: string, snapshot: Snapshot): Promise<void> {
  const refs = branches(dir)
  for (const ref of snapshot.refs.keys()) if (!refs.has(ref)) throw Error("branch removal is disabled")
  const updates: RefUpdate[] = []
  for (const [ref, next] of refs) {
    const old = snapshot.refs.get(ref) ?? null
    if (old === next) continue
    if (old) git(dir, ["merge-base", "--is-ancestor", old, next])
    updates.push({ ref, old, new: next })
  }
  if (!updates.length) return
  if (!refs.has("refs/heads/main")) throw Error("initial push must include main")
  // Repack just the newly reachable objects. Unreferenced client objects never
  // become part of the durable log. Refs and operation identity are ordered.
  git(dir, ["fsck", "--strict", "--no-reflogs", "--no-dangling"])
  const revisions = [...updates.map(u => u.new), ...Array.from(snapshot.refs.values(), oid => "^" + oid)]
  const pack = git(dir, ["pack-objects", "--stdout", "--revs", "--threads=1", "--quiet"], revisions.join("\n") + "\n")
  const operation = createHash("sha256").update(JSON.stringify([log.project, updates])).digest("hex")
  await log.push({ operation, updates, pack: new Uint8Array(pack) })
}

/** S3 keys are bound to the full account and project, including their case. */
export function gitProjectKey(repository: string): string {
  if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(repository)) throw Error("invalid project path")
  return createHash("sha256").update(repository).digest("hex")
}

export interface HostPolicy {
  readonly repository: string
  readonly secret: string
  readonly readers: readonly string[]
  readonly maintainers: readonly string[]
  readonly writable: boolean
}

function authorized(header: string | undefined, policy: HostPolicy, write: boolean): boolean {
  if (!header?.startsWith("Basic ")) return false
  const pair = Buffer.from(header.slice(6), "base64").toString()
  const colon = pair.indexOf(":")
  if (colon < 1) return false
  const auth = verifyAuthToken(policy.secret, pair.slice(colon + 1))
  if (!auth.ok || auth.payload.iatMs > Date.now() || !auth.payload.repos?.includes(policy.repository)) return false
  const maintainer = policy.maintainers.includes(auth.payload.actor)
  return write ? policy.writable && maintainer : maintainer || policy.readers.includes(auth.payload.actor)
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const buffers: Buffer[] = []
  let length = 0
  for await (const data of req) {
    length += data.length
    if (length > limit) throw Error("Git body exceeds limit")
    buffers.push(data)
  }
  const bytes = Buffer.concat(buffers)
  return req.headers["content-encoding"] === "gzip" ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes
}

/** Bind only on loopback behind a trusted TLS proxy with request and process limits. */
export function gitHost(log: GitPushLog, policy: HostPolicy) {
  assertValidAuthSecret(policy.secret)
  if (gitProjectKey(policy.repository) !== log.project) throw Error("project log mismatch")
  const base = "/v1/git/" + policy.repository + ".git"
  let busy = false
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    const reject = (status: number) => { res.writeHead(status).end() }
    const service = ["git-upload-pack", "git-receive-pack"].find(name =>
      (req.method === "GET" && req.url === base + "/info/refs?service=" + name) ||
      (req.method === "POST" && req.url === base + "/" + name))
    if (!service) return reject(404)
    const write = service === "git-receive-pack"
    if (!req.headers.authorization) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Hub"')
      return reject(401)
    }
    if (!authorized(req.headers.authorization, policy, write)) return reject(404)
    const post = req.method === "POST"
    if (post && req.headers["content-type"] !== "application/x-" + service + "-request") return reject(415)
    if (Number(req.headers["content-length"]) > limit) return reject(413)
    if (busy) return reject(503)
    busy = true
    try {
      const input = post ? await body(req) : Buffer.alloc(0)
      const output = await withGitSnapshot(log, async (dir, snapshot) => {
        const args = ["-c", "receive.denyNonFastForwards=true", "-c", "receive.denyDeletes=true",
          "-c", "receive.fsckObjects=true", "-c", "receive.maxInputSize=32m", "-c", "receive.autogc=false",
          service.slice(4), "--stateless-rpc"]
        if (!post) args.push("--advertise-refs")
        const v2 = !write && req.headers["git-protocol"] === "version=2"
        const result = git(dir, [...args, "."], input, v2 ? { GIT_PROTOCOL: "version=2" } : {})
        if (post && write) {
          if (!authorized(req.headers.authorization, policy, true)) throw Error("expired authorization")
          // The receive-pack success reply stays private until S3 publication.
          await publish(log, dir, snapshot)
        }
        if (post || v2) return result
        const line = "# service=" + service + "\n"
        return Buffer.concat([Buffer.from((line.length + 4).toString(16).padStart(4, "0") + line + "0000"), result])
      })
      res.setHeader("Content-Type", "application/x-" + service + (post ? "-result" : "-advertisement"))
      res.end(output)
    } catch {
      // Never send raw Git or provider errors. Re-fetch before deciding the
      // outcome of an interrupted push. No acknowledgement on ambiguity.
      if (!res.headersSent) reject(503)
      else res.destroy()
    } finally {
      busy = false
    }
  })
}
