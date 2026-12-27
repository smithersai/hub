/** Sandboxes, stacks and peer sync of snapshot projects, as their clients use them over real HTTP. */
import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeHubHttpPeer } from "../src/index.ts"
import { startHub, type TestHub, token } from "./support/fsHarness.ts"

let hub: TestHub
let mirror: TestHub
beforeAll(async () => {
  hub = await startHub()
  mirror = await startHub()
})
afterAll(async () => {
  await hub.close()
  await mirror.close()
})

type Caller = string | { readonly token: string }
interface Answer {
  readonly status: number
  readonly text: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly json: any
}
async function api(caller: Caller, method: string, path: string, body?: unknown, at: TestHub = hub): Promise<Answer> {
  const response = await fetch(`${at.url}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${typeof caller === "string" ? token(caller) : caller.token}` },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}
/** An answer that must have the status given. */
async function ok(status: number, caller: Caller, method: string, path: string, body?: unknown, at: TestHub = hub): Promise<Answer["json"]> {
  const answer = await api(caller, method, path, body, at)
  expect([method, path, answer.status, status === answer.status ? "" : answer.text]).toEqual([method, path, status, ""])
  return answer.json
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const upload = async (caller: Caller, text: string): Promise<string> => (await ok(201, caller, "PUT", `/blobs/${sha256(text)}`, text)).sha256
const head = async (caller: Caller, repo: string, ref: string, at: TestHub = hub): Promise<string> => (await ok(200, caller, "GET", `/repos/${repo}/refs/${ref}`, undefined, at)).commitId

/** Commit files by path; null deletes one. */
async function commit(caller: Caller, repo: string, targetRef: string, files: Readonly<Record<string, string | null>>, extra: Record<string, unknown> = {}): Promise<string> {
  const delta = []
  for (const [path, text] of Object.entries(files)) delta.push(text === null ? { path, op: "tombstone" } : { path, op: "put", sha256: await upload(caller, text) })
  return (await ok(201, caller, "POST", `/repos/${repo}/commits`, { targetRef, message: "change", delta, ...extra })).commitId
}
/** Every file of a commit with its text, read back as a client reads it. */
async function files(caller: Caller, repo: string, commitId: string, at: TestHub = hub): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of (await ok(200, caller, "GET", `/repos/${repo}/commits/${commitId}/tree.json`, undefined, at)).entries) {
    if (entry.kind !== "file") continue
    const blob = await api(caller, "GET", `/blobs/${entry.sha256}`, undefined, at)
    expect(blob.status).toBe(200)
    out[entry.path] = blob.text
  }
  return out
}
const grant = (repoId: string, targetActor: string, role: "maintainer" | "contributor" | "viewer") => hub.run(hub.vcs.grantRole({ actor: "ada", repoId, targetActor, role }))

describe("a sandbox", () => {
  it("is forked with its unsaved work, and from then on neither side sees the other's", async () => {
    const repo = "box/app"
    await hub.legacy("ada", "box", "app")
    await grant(repo, "bob", "viewer")
    const base = await commit("ada", repo, "main", { "a.txt": "a1" })
    await hub.run(hub.vcs.createSandbox({ actor: "ada", sandboxId: "box-src", mounts: [{ repoId: repo }], allowedActors: ["bob"] }))
    const draft = await upload("ada", "box draft")
    // What is uploaded and not yet attached is its uploader's alone, even from someone who may read the project.
    expect((await api("bob", "GET", `/blobs/${draft}`)).status).toBe(403)
    const overlay = [{ repoId: repo, path: "draft.txt", op: "put", sha256: draft }, { repoId: repo, path: "a.txt", op: "tombstone" }]
    expect((await ok(200, "ada", "PUT", "/sandboxes/box-src/overlay", { expectedGeneration: 1, overlay })).generation).toBe(2)
    // Main moves on; the sandbox and its fork still stand on the commit they were opened at.
    const later = await commit("ada", repo, "main", { "a.txt": "a2" })

    const forked = await ok(201, "bob", "POST", "/sandboxes/box-src/fork", { newSandboxId: "box-fork" })
    const ref = "stacks/bob/box-fork"
    expect(forked).toMatchObject({ owner: "bob", callerActor: "bob", parentSandboxId: "box-src", generation: 1, allowedActors: [], mounts: [{ repoId: repo, ref, baseCommitId: base, writable: true }] })
    expect(forked.overlay.map((e: { path: string; op: string }) => [e.path, e.op])).toEqual([["draft.txt", "put"], ["a.txt", "tombstone"]])
    expect(await head("bob", repo, ref)).toBe(base)
    // Not even its parent's owner may look into the fork.
    expect((await api("ada", "GET", "/sandboxes/box-fork")).status).toBe(403)

    // The parent drops the draft. The fork keeps it, with the right to read it.
    expect((await ok(200, "ada", "PUT", "/sandboxes/box-src/overlay", { expectedGeneration: 2, overlay: [] })).generation).toBe(3)
    expect((await ok(200, "bob", "GET", "/sandboxes/box-src")).overlay).toEqual([])
    expect((await ok(200, "bob", "GET", "/sandboxes/box-fork")).overlay).toEqual(forked.overlay)
    expect((await api("bob", "GET", `/blobs/${draft}`)).text).toBe("box draft")

    // Bob may save the work to the fork's own branch, and only there.
    const delta = [{ path: "draft.txt", op: "put", sha256: draft }, { path: "a.txt", op: "tombstone" }]
    expect((await api("bob", "POST", `/repos/${repo}/commits`, { targetRef: "main", message: "m", delta })).status).toBe(403)
    const saved = await ok(201, "bob", "POST", `/repos/${repo}/commits`, { targetRef: ref, baseCommitId: base, message: "m", delta })
    expect(saved.parentIds).toEqual([base])
    expect(await files("bob", repo, saved.commitId)).toEqual({ "draft.txt": "box draft" })
    expect(await head("ada", repo, "main")).toBe(later)
    expect(await files("ada", repo, later)).toEqual({ "a.txt": "a2" })
  })

  it("keeps the save that came first when two start from one generation", async () => {
    const repo = "gen/app"
    await hub.legacy("ada", "gen", "app")
    await ok(201, "ada", "POST", "/sandboxes", { sandboxId: "gen-box", mounts: [{ repoId: repo }] })
    const save = async (text: string, expectedGeneration: number) =>
      api("ada", "PUT", "/sandboxes/gen-box/overlay", { expectedGeneration, overlay: [{ repoId: repo, path: "n.txt", op: "put", sha256: await upload("ada", text) }] })
    expect((await save("first", 1)).status).toBe(200)
    const late = await save("second", 1)
    expect([late.status, late.json.tag]).toEqual([409, "HubConflictError"])
    const now = await ok(200, "ada", "GET", "/sandboxes/gen-box")
    expect([now.generation, now.overlay.map((e: { sha256: string }) => e.sha256)]).toEqual([2, [sha256("first")]])
    expect((await save("second", 2)).json.generation).toBe(3)
  })

  it("closes, with every fork and draft in it, to a removed member and to a token for another project", async () => {
    const repo = "shut/app"
    await hub.legacy("ada", "shut", "app")
    await hub.legacy("bob", "shut-other", "app")
    await grant(repo, "bob", "viewer")
    await hub.run(hub.vcs.createSandbox({ actor: "ada", sandboxId: "shut-src", mounts: [{ repoId: repo }], allowedActors: ["bob"] }))
    const draft = await upload("ada", "shut draft")
    await ok(200, "ada", "PUT", "/sandboxes/shut-src/overlay", { overlay: [{ repoId: repo, path: "d.txt", op: "put", sha256: draft }] })
    await ok(201, "bob", "POST", "/sandboxes/shut-src/fork", { newSandboxId: "shut-fork" })

    const attempts = [
      ["GET", "/sandboxes/shut-src"],
      ["GET", "/sandboxes/shut-fork"],
      ["GET", `/blobs/${draft}`],
      ["POST", "/blobs/batch", { sha256s: [draft] }],
      ["PUT", "/sandboxes/shut-fork/overlay", { overlay: [] }],
      ["POST", "/sandboxes/shut-src/fork", { newSandboxId: "shut-again" }]
    ] as const
    const statuses = async (caller: Caller) => {
      const out = []
      for (const [method, path, body] of attempts) out.push((await api(caller, method, path, body)).status)
      return out
    }
    const refused = attempts.map(() => 403)
    expect(await statuses({ token: token("bob", ["shut-other/app"]) })).toEqual(refused)
    // The same person with a token for this project may do the first four, so it was the token that was refused.
    const scoped = { token: token("bob", [repo]) }
    for (const [method, path, body] of attempts.slice(0, 4)) expect((await api(scoped, method, path, body)).status).toBe(200)

    await hub.run(hub.vcs.revokeRole({ actor: "ada", repoId: repo, targetActor: "bob" }))
    expect(await statuses("bob")).toEqual(refused)
    // Nothing the refused calls asked for was done.
    expect((await api("ada", "GET", `/repos/${repo}/refs/stacks/bob/shut-again`)).status).toBe(404)
    await grant(repo, "bob", "viewer")
    expect((await ok(200, "bob", "GET", "/sandboxes/shut-fork")).overlay).toHaveLength(1)
    expect((await api("bob", "GET", "/sandboxes/shut-again")).status).toBe(404)
  })
})

describe("a stack", () => {
  it("lands once, by a maintainer, with what main gained meanwhile", async () => {
    const repo = "stack/app"
    await hub.legacy("ada", "stack", "app")
    await grant(repo, "cy", "contributor")
    await commit("ada", repo, "main", { "a.txt": "a1", "b.txt": "b1", "gone.txt": "g", "old.txt": "o" })
    const stack = await ok(201, "cy", "POST", `/repos/${repo}/stacks`, { name: "work" })
    await commit("cy", repo, stack.headRef, { "b.txt": "b2" })
    const tip = await commit("cy", repo, stack.headRef, { "gone.txt": null, "new.txt": "n" })
    const main = await commit("ada", repo, "main", { "a.txt": "a2", "old.txt": null })
    const at = `/repos/${repo}/stacks/${stack.stackId}`

    // Landing it as it is would undo what main gained.
    expect((await api("ada", "POST", `${at}/land`)).status).toBe(409)
    expect([await head("ada", repo, "main"), await head("cy", repo, stack.headRef)]).toEqual([main, tip])

    const rebased = await ok(200, "cy", "POST", `${at}/rebase`)
    expect([rebased.status, rebased.baseCommitId]).toEqual(["open", main])
    expect(rebased.commitIds).toEqual([await head("cy", repo, stack.headRef)])
    expect((await api("cy", "POST", `${at}/land`)).status).toBe(403)
    expect(await head("ada", repo, "main")).toBe(main)

    const landed = await ok(200, "ada", "POST", `${at}/land`)
    expect(landed.parentIds).toEqual([main])
    expect(await head("ada", repo, "main")).toBe(landed.commitId)
    expect(await files("ada", repo, landed.commitId)).toEqual({ "a.txt": "a2", "b.txt": "b2", "new.txt": "n" })
    for (const action of ["land", "rebase"]) expect((await api("ada", "POST", `${at}/${action}`)).status).toBe(409)
    expect(await head("ada", repo, "main")).toBe(landed.commitId)
  })

  it("that conflicts names the path and stays as it was, until its owner settles it", async () => {
    const repo = "clash/app"
    await hub.legacy("ada", "clash", "app")
    for (const actor of ["cy", "di"]) await grant(repo, actor, "contributor")
    const base = await commit("ada", repo, "main", { "a.txt": "a1", "b.txt": "b1" })
    const stack = await ok(201, "cy", "POST", `/repos/${repo}/stacks`, {})
    const tip = await commit("cy", repo, stack.headRef, { "a.txt": "theirs", "b.txt": "b2" })
    const main = await commit("ada", repo, "main", { "a.txt": "ours" })
    const at = `/repos/${repo}/stacks/${stack.stackId}`

    const refused = await api("cy", "POST", `${at}/rebase`)
    expect(refused.status).toBe(409)
    expect(refused.json.error).toContain("a.txt(modify-modify)")
    expect(refused.json.error).not.toContain("b.txt")
    expect(await hub.run(hub.vcs.getStack("cy", repo, stack.stackId))).toMatchObject({ status: "open", baseCommitId: base, commitIds: [tip] })
    expect([await head("ada", repo, "main"), await head("cy", repo, stack.headRef)]).toEqual([main, tip])

    await commit("cy", repo, stack.headRef, { "a.txt": "ours" })
    // Another contributor may not move it, however clean it is now.
    expect((await api("di", "POST", `${at}/rebase`)).status).toBe(403)
    await ok(200, "cy", "POST", `${at}/rebase`)
    const landed = await ok(200, "ada", "POST", `${at}/land`)
    expect(await files("ada", repo, landed.commitId)).toEqual({ "a.txt": "ours", "b.txt": "b2" })
  })
})

describe("a mirror of another Hub", () => {
  it("follows its source, and a refused sync leaves it as it was", async () => {
    const repo = "peer/app"
    await hub.legacy("ada", "peer", "app")
    const first = await commit("ada", repo, "main", { "a.txt": "peer a1", "keep.txt": "peer keep" })
    const peer = makeHubHttpPeer(hub.url, token("ada"))
    const sync = (actor: string, extra: { expectedHeadCommitId?: string } = {}, from = peer) =>
      mirror.run(mirror.vcs.syncFromPeer({ actor, peer: from, repoId: repo, ref: "main", ...extra }))
    const fails = (attempt: Promise<unknown>) => attempt.then(() => "synced", (error: { _tag: string }) => error._tag)

    expect((await sync("ada")).commitId).toBe(first)
    expect(await files("ada", repo, first, mirror)).toEqual({ "a.txt": "peer a1", "keep.txt": "peer keep" })

    const second = await commit("ada", repo, "main", { "a.txt": "peer a2" })
    // A source that sends other bytes, of the right length, for the one blob the mirror lacks.
    const liar = { ...peer, getBlob: () => peer.getBlob("ada", sha256("peer a1")) }
    expect(await fails(sync("ada", {}, liar))).toBe("HubCorruptionError")
    expect(await fails(sync("ada", { expectedHeadCommitId: second }))).toBe("HubConflictError")
    await mirror.run(mirror.vcs.grantRole({ actor: "ada", repoId: repo, targetActor: "cy", role: "contributor" }))
    expect(await fails(sync("cy"))).toBe("HubPermissionError")
    expect(await head("ada", repo, "main", mirror)).toBe(first)
    expect((await api("ada", "GET", `/repos/${repo}/commits/${second}`, undefined, mirror)).status).toBe(404)

    expect((await sync("ada", { expectedHeadCommitId: first })).commitId).toBe(second)
    expect(await head("ada", repo, "main", mirror)).toBe(second)
    // Someone who may read the mirror may read what came with the sync; a stranger may not.
    expect(await files("cy", repo, second, mirror)).toEqual({ "a.txt": "peer a2", "keep.txt": "peer keep" })
    expect((await api("eve", "GET", `/blobs/${sha256("peer a2")}`, undefined, mirror)).status).toBe(403)
  })
})

describe("the default branch of a mirror", () => {
  const peer = () => makeHubHttpPeer(hub.url, token("ada"))
  const source = async (name: string, defaultBranch: string) => {
    const repo = "defaults/" + name
    await hub.run(hub.vcs.createRepo({ actor: "ada", org: "defaults", name, defaultBranch }))
    const first = await commit("ada", repo, defaultBranch, { init: "base" })
    return { repo, first }
  }
  const sync = (repoId: string, ref: string, from = peer()) =>
    mirror.run(mirror.vcs.syncFromPeer({ actor: "ada", peer: from, repoId, ref }))
  const local = async (repo: string) => (await mirror.run(mirror.vcs.listRepos("ada"))).find((r) => r.id === repo)

  it.each(["trunk", "release/stable", "main"])("opens a default stack and sandbox after syncing %s", async (defaultBranch) => {
    const { repo, first } = await source(defaultBranch.replace("/", "-"), defaultBranch)
    expect((await sync(repo, defaultBranch)).commitId).toBe(first)
    const stack = await ok(201, "ada", "POST", "/repos/" + repo + "/stacks", {}, mirror)
    expect(stack).toMatchObject({ baseRef: defaultBranch, baseCommitId: first })
    const box = await ok(201, "ada", "POST", "/sandboxes", { mounts: [{ repoId: repo }] }, mirror)
    expect(box.mounts).toMatchObject([{ ref: defaultBranch, baseCommitId: first }])
  })

  it("imports the source default even if another ref arrives first", async () => {
    const { repo } = await source("topic-first", "trunk")
    const stack = await ok(201, "ada", "POST", "/repos/" + repo + "/stacks", {})
    await sync(repo, stack.headRef)
    expect((await local(repo))?.defaultBranch).toBe("trunk")
    await sync(repo, "trunk")
    expect((await local(repo))?.defaultBranch).toBe("trunk")
  })

  it("keeps an existing local default", async () => {
    const { repo } = await source("existing", "trunk")
    await mirror.run(mirror.vcs.createRepo({ actor: "ada", org: "defaults", name: "existing", defaultBranch: "local" }))
    await sync(repo, "trunk")
    expect((await local(repo))?.defaultBranch).toBe("local")
  })

  it("keeps the previous main fallback for a peer without default branch metadata", async () => {
    const { repo } = await source("legacy", "main")
    const old = peer()
    await sync(repo, "main", { ...old, resolveRef: (actor, id, ref) =>
      Effect.map(old.resolveRef(actor, id, ref), (r) => ({ repoId: r.repoId, ref: r.ref, commitId: r.commitId, role: r.role, writable: r.writable })) })
    expect((await local(repo))?.defaultBranch).toBe("main")
  })

  it("rejects a malformed peer default before creating a mirror", async () => {
    const { repo } = await source("invalid", "trunk")
    const invalid = peer()
    await expect(sync(repo, "trunk", { ...invalid, resolveRef: (actor, id, ref) =>
      Effect.map(invalid.resolveRef(actor, id, ref), (r) => ({ ...r, defaultBranch: "bad name" })) }))
      .rejects.toMatchObject({ _tag: "HubInvalidInputError" })
    expect(await local(repo)).toBeUndefined()
  })
})

describe("nested stack landings", () => {
  async function pair(org: string) {
    const repo = org + "/app"
    const base = "/repos/" + repo + "/stacks"
    await hub.legacy("ada", org, "app")
    const main = await commit("ada", repo, "main", { init: "base" })
    const parent = await ok(201, "ada", "POST", base, {})
    const lower = await commit("ada", repo, parent.headRef, { lower: "one" })
    const child = await ok(201, "ada", "POST", base, { baseRef: parent.headRef })
    const upper = await commit("ada", repo, child.headRef, { upper: "two" })
    const land = (id: string) => api("ada", "POST", base + "/" + id + "/land")
    const state = (id: string) => hub.run(hub.vcs.getStack("ada", repo, id))
    return { repo, base, parent, child, main, lower, upper, land, state }
  }

  it("rejects a child after its parent lands, even on a retry", async () => {
    const { repo, parent, child, lower, upper, land, state } = await pair("closed")
    const first = await land(parent.stackId)
    expect(first.status).toBe(200)
    for (let i = 0; i < 2; i++) {
      expect((await land(child.stackId)).status).toBe(409)
      expect(await state(child.stackId)).toMatchObject({ status: "open", commitIds: [upper] })
      expect(await head("ada", repo, "main")).toBe(first.json.commitId)
      expect(await head("ada", repo, parent.headRef)).toBe(lower)
    }
  })

  it("carries the child tree through its open parent to main", async () => {
    const { repo, parent, child, main, lower, land, state } = await pair("open")
    const first = await land(child.stackId)
    expect(first.status).toBe(200)
    expect(first.json.parentIds).toEqual([lower])
    expect(await head("ada", repo, "main")).toBe(main)
    expect(await state(parent.stackId)).toMatchObject({ status: "open", commitIds: [lower, first.json.commitId] })
    const last = await land(parent.stackId)
    expect(last.status).toBe(200)
    expect(await files("ada", repo, last.json.commitId)).toEqual({ init: "base", lower: "one", upper: "two" })
  })

  it("keeps an advanced parent intact until its child is rebased", async () => {
    const { repo, base, parent, child, land } = await pair("ahead")
    const newer = await commit("ada", repo, parent.headRef, { later: "three" })
    expect((await land(child.stackId)).status).toBe(409)
    expect(await head("ada", repo, parent.headRef)).toBe(newer)
    await ok(200, "ada", "POST", base + "/" + child.stackId + "/rebase")
    const first = await land(child.stackId)
    expect(first.status).toBe(200)
    expect(await files("ada", repo, first.json.commitId)).toEqual({ init: "base", lower: "one", upper: "two", later: "three" })
  })

  it("allows only one of two siblings from the same base", async () => {
    const { repo, base, parent, child, land, state } = await pair("siblings")
    const other = await ok(201, "ada", "POST", base, { baseRef: parent.headRef })
    await commit("ada", repo, other.headRef, { other: "three" })
    const results = await Promise.all([land(child.stackId), land(other.stackId)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await head("ada", repo, parent.headRef)).toBe(results.find((r) => r.status === 200)!.json.commitId)
    expect((await Promise.all([state(child.stackId), state(other.stackId)])).map((s) => s.status).sort()).toEqual(["landed", "open"])
  })

  it("cannot silently lose a child when both levels land concurrently", async () => {
    const { repo, parent, child, lower, land, state } = await pair("both")
    const [a, b] = await Promise.all([land(parent.stackId), land(child.stackId)])
    expect([a.status, b.status]).toContain(200)
    if (b.status === 200) {
      if (a.status === 409) expect((await land(parent.stackId)).status).toBe(200)
      expect((await files("ada", repo, await head("ada", repo, "main"))).upper).toBe("two")
    } else {
      expect(b.status).toBe(409)
      expect((await state(child.stackId)).status).toBe("open")
      expect(await head("ada", repo, parent.headRef)).toBe(lower)
    }
  })

  it("rejects a second landing of the same child", async () => {
    const { child, land } = await pair("duplicate")
    const both = await Promise.all([land(child.stackId), land(child.stackId)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
  })

  it.each(["release/stable", "stacks/ada/fork", "stacks/cy/same-id", "stacks/ada/deep/topic"])(
    "still lands on an ordinary base named %s", async (name) => {
      const { repo, base, parent, main, land } = await pair("ordinary" + name.replaceAll("/", "-"))
      await land(parent.stackId)
      const ref = name.replace("same-id", parent.stackId)
      const before = await commit("ada", repo, ref, { topic: "base" }, { baseCommitId: main })
      const stack = await ok(201, "ada", "POST", base, { baseRef: ref })
      await commit("ada", repo, stack.headRef, { topic: "edit" })
      const result = await land(stack.stackId)
      expect(result.status).toBe(200)
      expect(result.json.parentIds).toEqual([before])
      expect(await head("ada", repo, ref)).toBe(result.json.commitId)
      expect((await files("ada", repo, result.json.commitId)).topic).toBe("edit")
    })
})

describe("HTTP change validation", () => {
  const repoId = "edits/validation"
  const sandbox = "/sandboxes/change-input"
  const path = "draft"
  const dir = { repoId, path, op: "mkdir" }
  const save = (body: unknown) => api("ada", "PUT", sandbox + "/overlay", body)
  const snapshot = () => ok(200, "ada", "GET", sandbox)
  const publish = (delta: readonly unknown[]) => api("ada", "POST", `/repos/${repoId}/commits`, {
    targetRef: "main", message: "change", delta
  })

  beforeAll(async () => {
    await hub.legacy("ada", "edits", "validation")
    await commit("ada", repoId, "main", { seed: "start" })
    await ok(201, "ada", "POST", "/sandboxes", { sandboxId: "change-input", mounts: [{ repoId }] })
    await ok(200, "ada", "PUT", sandbox + "/overlay", { overlay: [dir] })
  })

  for (const [label, body] of [
    ["null entry", { overlay: [null] }],
    ["invalid second entry", { overlay: [dir, null] }],
    ["null mount", { mounts: [null], overlay: [] }],
    ["missing mount base", { mounts: [{ repoId, ref: "main" }], overlay: [] }],
    ["array as mount ref", { mounts: [{ repoId, ref: ["main"], baseCommitId: "bad" }], overlay: [] }],
    ["fractional generation", { expectedGeneration: 1.5, overlay: [] }],
    ["negative generation", { expectedGeneration: -1, overlay: [] }],
    ["text permissions", { overlay: [{ ...dir, mode: "0755" }] }],
    ["non-integer size", { overlay: [{ ...dir, size: 1.5 }] }],
    ["numeric target", { overlay: [{ ...dir, op: "symlink", target: 4 }] }],
    ["array in place of a blob name", { overlay: [{ ...dir, op: "put", sha256: [sha256("start")] }] }]
  ] as const) {
    it(`rejects ${label} without replacing a checkpoint`, async () => {
      const before = await snapshot()
      const result = await save(body)
      expect([result.status, result.json.tag]).toEqual([400, "HubInvalidInputError"])
      expect(await snapshot()).toEqual(before)
    })
  }

  for (const [label, mode] of [
    ["octal text", "0644"], ["null", null], ["fraction", 420.25], ["boolean", true],
    ["negative", -1], ["above u32", 2 ** 32], ["array", [420]], ["object", {}]
  ] as const) {
    it(`rejects a commit mode of ${label} without moving main`, async () => {
      const before = await head("ada", repoId, "main")
      const result = await publish([{ path: "first", op: "mkdir" }, { path, op: "mkdir", mode }])
      expect([result.status, result.json.tag]).toEqual([400, "HubInvalidInputError"])
      expect(await head("ada", repoId, "main")).toBe(before)
    })
  }

  it("accepts numeric modes and returns the stored file and directory modes", async () => {
    const put = { path: "tool", op: "put", mode: 0o100755, sha256: await upload("ada", "run"), size: 3 }
    const result = await publish([put, { path: "src", op: "mkdir", mode: 0o750 }])
    expect(result.status).toBe(201)
    const tree = await ok(200, "ada", "GET", `/repos/${repoId}/commits/${result.json.commitId}/tree.json`)
    expect(tree.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "tool", mode: 0o100755 }),
      expect.objectContaining({ path: "src", mode: 0o040750 })
    ]))
  })

  it("accepts saved mount data and computes writability and byte sizes on the server", async () => {
    const before = await snapshot()
    const mount = { ...before.mounts[0], writable: false }
    const result = await save({
      mounts: [mount], expectedGeneration: before.generation,
      overlay: [dir, { repoId, path: "tool", op: "put", mode: 0o755, sha256: await upload("ada", "run") },
        { repoId, path: "link", op: "symlink", target: "tool" }, { repoId, path: "seed", op: "tombstone" }]
    })
    expect(result.status).toBe(200)
    expect(result.json.generation).toBe(before.generation + 1)
    expect(result.json.mounts[0].writable).toBe(true)
    expect(result.json.overlay[1]).toMatchObject({ size: 3, mode: 0o755 })
    expect(result.json.overlay[2]).toMatchObject({ size: 4, target: "tool" })
    expect((await snapshot()).overlay).toEqual(result.json.overlay)
  })
})
