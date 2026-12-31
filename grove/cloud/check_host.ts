import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { signAuthToken } from "../../src/Auth.ts"
import { gitHost, gitProjectKey } from "./host.ts"
import { GitPushLog, type Bytes, type GetResult, type LogStorage, type PutResult } from "./log.ts"

class Store implements LogStorage {
  readonly objects = new Map<string, { body: Bytes; etag: string }>()
  sequence = 0
  fault: "none" | "read" | "lose" | "stop" = "none"

  async get(key: string, max: number): Promise<GetResult> {
    if (this.fault === "read") throw Error("read unavailable")
    const value = this.objects.get(key)
    if (!value) return { status: "missing" }
    assert.ok(value.body.length <= max)
    return { status: "found", ...value }
  }
  async put(key: string, body: Bytes, _digest: string, expected: string | null): Promise<PutResult> {
    if (expected !== (this.objects.get(key)?.etag ?? null)) return { status: "conflict" }
    const index = key.endsWith("/index.json")
    if (index && this.fault === "stop") throw Error("index unavailable")
    const etag = '"' + (++this.sequence) + '"'
    this.objects.set(key, { body, etag })
    if (index && this.fault === "lose") return { status: "unknown", cause: Error("lost reply") }
    return { status: "written", etag }
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return "http://127.0.0.1:" + address.port + "/v1/git/team/project.git"
}

test("a real authenticated Git push publishes once and another empty host can clone every branch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-client-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store()
  const open = () => new GitPushLog(store, gitProjectKey("team/project"), { attempts: 3, backoffMs: 0 })
  const log = open()
  await log.create()
  const secret = randomBytes(32).toString("hex")
  const policy = { repository: "team/project", secret, readers: ["reader"], maintainers: ["owner"], writable: true }
  assert.throws(() => gitHost(log, { ...policy, repository: "other/project" }), /project log mismatch/)
  const first = gitHost(log, policy)
  const second = gitHost(open(), { ...policy, writable: false })
  t.after(() => { first.close(); second.close() })
  const target = await listen(first)
  const peer = await listen(second)
  const credential = (actor: string, repo = policy.repository) => {
    const token = signAuthToken(secret, { actor, iatMs: 0, expMs: Date.now() + 60_000, repos: [repo] })
    return "Authorization: Basic " + Buffer.from("git:" + token).toString("base64")
  }
  const owner = credential("owner")
  const reader = credential("reader")
  const git = async (key: string, ...args: string[]) => {
    const env = {
      PATH: process.env["PATH"], HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: key,
    }
    return (await promisify(execFile)("git", args, { env, cwd: dir, timeout: 20_000 })).stdout.trim()
  }
  const commit = async (value: string) => {
    writeFileSync(join(dir, "note"), value)
    await git("", "add", "note")
    await git("", "commit", "-qm", "fixture")
    return git("", "rev-parse", "HEAD")
  }
  await git("", "init", "-q", "-b", "main")
  const base = await commit("seed")
  await git("", "branch", "test/nested")
  await assert.rejects(git("", "ls-remote", target))
  await assert.rejects(git(credential("owner", "other/project"), "ls-remote", target))
  await assert.rejects(git(reader, "push", target, "main"))
  assert.equal((await log.read()).seq, 0)
  store.fault = "lose"
  await git(owner, "push", "--atomic", target, "main", "test/nested")
  assert.equal((await log.read()).seq, 1)
  await git(owner, "push", target, "main")
  assert.equal((await log.read()).seq, 1)
  store.fault = "none"
  const next = await commit("oak")
  await assert.rejects(git(owner, "push", peer, "main"))
  store.fault = "stop"
  await assert.rejects(git(owner, "push", target, "main"))
  assert.equal((await log.read()).refs.get("refs/heads/main"), base)
  store.fault = "none"
  await git(owner, "push", target, "main")
  assert.equal((await log.read()).seq, 2)
  first.close()
  await git(reader, "clone", "-q", peer, "restored")
  assert.equal(await git("", "-C", "restored", "rev-parse", "HEAD"), next)
  assert.equal(await git("", "-C", "restored", "rev-parse", "origin/test/nested"), base)
  assert.equal(await git("", "-C", "restored", "show", "HEAD:note"), "oak")
  assert.equal(await git("", "-C", "restored", "show", "origin/test/nested:note"), "seed")
  store.fault = "read"
  await assert.rejects(git(reader, "ls-remote", peer))
  store.fault = "none"
  const third = gitHost(open(), policy)
  t.after(() => { third.close() })
  const restarted = await listen(third)
  await assert.rejects(git(owner, "push", restarted, "+" + base + ":refs/heads/main"))
  await assert.rejects(git(owner, "push", restarted, ":refs/heads/test/nested"))
  await assert.rejects(git(owner, "push", restarted, "HEAD:refs/tags/v1"))
  assert.equal((await log.read()).seq, 2)
  assert.equal((await log.read()).refs.get("refs/heads/main"), next)
})
