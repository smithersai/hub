/** The Hub's merge and history walks against Git's own, on random histories. */
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS, FsError } from "../src/index.ts"
import { type PackedObject, scanPack } from "../src/internal/gitPack.ts"
import { removeTempDirs, Repo } from "./support/fsHarness.ts"
import { Client, type Files, openFs, Stores } from "./support/fsWorld.ts"
import { type Random, rng } from "./support/random.ts"

afterAll(removeTempDirs)
const ada = { actor: "ada" }
const PATHS = ["a", "b", "d", "d/a", "d/e", "d/e/f", "g/h", "g/h/i", "a.b", "z/z/z"]
const run = Effect.runPromise

function edit(files: Files, random: Random, changes: number): Files {
  const next: Record<string, string> = { ...files }
  for (let i = 0; i < changes; i++) {
    const path = random.pick(PATHS)
    // A file cannot sit where a folder is; writing one removes the other.
    for (const other of Object.keys(next)) if (other.startsWith(`${path}/`) || path.startsWith(`${other}/`)) delete next[other]
    if (random.int(3) === 0) delete next[path]
    else next[path] = `${random.int(3)}\n`
  }
  return next
}

async function project(git: Client, heads: Readonly<Record<string, string>>) {
  const fs = await openFs(new Stores())
  await run(fs.createProject(ada, { project: "ada/p", requestId: "p" }))
  for (const [name, head] of Object.entries(heads)) {
    await run(fs.uploadPack(ada, "ada/p", git.pack(head)))
    await run(fs.push(ada, "ada/p", name, { expectedHead: null, head }))
  }
  return fs
}

describe("merge", () => {
  it("agrees with git merge-tree: same tree when clean, same paths when not", async () => {
    const outcomes = { clean: 0, conflict: 0 }
    for (let seed = 1; seed <= 150; seed++) {
      const random = rng(seed)
      const git = new Client()
      const start = edit({}, random, 8)
      const base = git.commit(start, [])
      const ours = git.commit(edit(start, random, 1 + random.int(3)), [base])
      const theirs = git.commit(edit(start, random, 1 + random.int(3)), [base])
      const fs = await project(git, { main: theirs, b: ours })
      const repo = new Repo()
      for (const head of [ours, theirs]) repo.gitBytes(["unpack-objects", "-q"], git.pack(head))
      const truth = repo.try("-c", "merge.renames=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs)
      const got = await run(Effect.match(fs.update(ada, "ada/p", "b", { expectedHead: ours }), { onSuccess: (r) => r, onFailure: (e) => e }))
      if (truth.status === 0) {
        outcomes.clean++
        expect([seed, "branch" in got && got.branch.tree]).toEqual([seed, truth.out.trim()])
      } else {
        outcomes.conflict++
        expect([seed, got instanceof FsError && got.code]).toEqual([seed, "merge_conflict"])
        const paths = (got as unknown as { details: { conflicts: Array<{ path: string }> } }).details.conflicts.map((c) => c.path).sort()
        // Git renames the file of a file/folder clash to `name~side`; the Hub names the path itself.
        const theirsToo = [...new Set(truth.out.trim().split("\n").slice(1).map((p) => p.replace(/~[0-9a-f]+$/, "")))].sort()
        expect([seed, paths]).toEqual([seed, theirsToo])
      }
    }
    expect(outcomes.clean).toBeGreaterThan(30)
    expect(outcomes.conflict).toBeGreaterThan(30)
  }, 120_000)
})

async function exported(fs: Awaited<ReturnType<typeof openFs>>, want: ReadonlyArray<string>, have: ReadonlyArray<string>): Promise<ReadonlyArray<PackedObject>> {
  const out = await run(fs.exportPack(ada, "ada/p", { want, have }))
  const chunks: Array<Uint8Array> = []
  await run(Stream.runForEach(out.bytes, (chunk) => Effect.sync(() => void chunks.push(chunk))))
  return scanPack(Buffer.concat(chunks), { ...DEFAULT_FS_LIMITS, packObjects: 1e6 }).objects
}

describe("an export", () => {
  it("holds all the receiver lacks, when files and folders return to what they were", async () => {
    let returned = 0
    for (let seed = 1; seed <= 1_500; seed++) {
      const random = rng(seed)
      const git = new Client()
      const states: Array<Files> = [edit({}, random, 6)]
      const commits = [git.commit(states[0]!, [])]
      for (let i = 1; i < 3 + random.int(8); i++) {
        const back = random.int(3) === 0
        if (back) returned++
        const files = back ? random.pick(states) : edit(states[states.length - 1]!, random, 1 + random.int(2))
        const parents = new Set([commits[Math.max(0, commits.length - 1 - (random.int(4) === 0 ? random.int(3) : 0))]!])
        if (random.int(4) === 0) parents.add(random.pick(commits))
        states.push(files)
        commits.push(git.commit(files, [...parents]))
      }
      const head = commits[commits.length - 1]!
      const fs = await project(git, { main: head })
      const known = [...git.reach(head)].filter((oid) => commits.includes(oid))
      const have = random.int(2) === 0 ? [] : [random.pick(known)]
      const held = new Set(have.flatMap((oid) => [...git.reach(oid)]))
      const sent = new Set((await exported(fs, [head], have)).map((o) => o.oid))
      expect([seed, [...git.reach(head)].filter((oid) => !held.has(oid) && !sent.has(oid))]).toEqual([seed, []])
    }
    expect(returned).toBeGreaterThan(1_000)
  }, 120_000)
})

describe("history", () => {
  it("finds the same merge bases and ancestors as Git on random graphs", async () => {
    let crossed = 0
    for (let seed = 1; seed <= 100; seed++) {
      const random = rng(seed)
      const git = new Client()
      const commits = [git.commit({ a: "0" }, [])]
      for (let i = 1; i < 14; i++) {
        const parents = new Set([commits[Math.max(0, commits.length - 1 - random.int(5))]!])
        if (random.int(2) === 0) parents.add(commits[Math.max(0, commits.length - 1 - random.int(4))]!)
        commits.push(git.commit({ a: String(i) }, [...parents]))
      }
      const [a, b] = [commits[13]!, commits[12 - random.int(3)]!]
      const fs = await project(git, { main: b, x: a })
      const repo = new Repo()
      for (const head of [a, b]) repo.gitBytes(["unpack-objects", "-q"], git.pack(head))
      const bases = repo.git("merge-base", "--all", a, b).split("\n")
      const branch = await run(fs.getBranch(ada, "ada/p", "x"))
      expect([seed, bases.includes(branch.base!.commit)]).toEqual([seed, true])
      const dry = await run(Effect.match(fs.update(ada, "ada/p", "x", { expectedHead: a, dryRun: true }), { onSuccess: (r) => r.status as string, onFailure: (e) => (e instanceof FsError ? String(e.details?.["reason"] ?? e.code) : "?") }))
      if (bases.includes(b)) expect([seed, dry]).toEqual([seed, "current"])
      else if (bases.includes(a)) expect([seed, dry]).toEqual([seed, "fast_forward"])
      else if (bases.length > 1) {
        crossed++
        expect([seed, dry]).toEqual([seed, "ambiguous_merge_base"])
      } else expect([seed, ["merged", "merge_conflict"].includes(dry)]).toEqual([seed, true])

      // An export carries exactly what `git rev-list` says the receiver lacks.
      const objects = await exported(fs, [a], [b])
      const sent = objects.filter((o) => o.kind === "commit").map((o) => o.oid).sort()
      expect([seed, sent]).toEqual([seed, repo.git("rev-list", a, `^${b}`).split("\n").filter((l) => l !== "").sort()])
      for (const oid of repo.git("rev-list", "--objects", a, `^${b}`).split("\n").filter((l) => l !== "")) expect(objects.some((o) => o.oid === oid.slice(0, 40))).toBe(true)
    }
    expect(crossed).toBeGreaterThan(2)
  }, 120_000)
})
