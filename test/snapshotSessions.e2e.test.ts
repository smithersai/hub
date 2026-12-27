import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it } from "vitest"
import {
  decodeSfs1Manifest, Hub, HubLive, MetadataStoreMemory, ObjectStoreMemory,
  type DeltaEntry
} from "../src/index.ts"

const run = Effect.runPromise
const actor = "ada"
const repoId = "studio/docs"
const folder = (path: string): DeltaEntry => ({ path, op: "mkdir" })
const link = (target: string): DeltaEntry => ({ path: "current", op: "symlink", target })

async function session() {
  const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))
  const svc = Context.get(await run(Effect.scoped(Layer.build(layer))), Hub)
  await run(svc.createRepo({ actor, org: "studio", name: "docs" }))
  const save = (targetRef: string, message: string, ...delta: DeltaEntry[]) =>
    run(svc.commit({ actor, repoId, targetRef, message, delta }))
  const base = await save("main", "initial", folder("docs/v1"), link("docs/v1"))
  const stack = await run(svc.createStack({ actor, repoId, name: "revision" }))
  const ref = stack.headRef
  const read = (commitId: string) => run(svc.getTree(actor, repoId, commitId))
  const head = async (name: string) => (await run(svc.resolveRef(actor, repoId, name))).commitId
  const history = () => run(svc.getStack(actor, repoId, stack.stackId))
  const rebase = () => run(svc.rebaseStack({ actor, repoId, stackId: stack.stackId }))
  const land = () => run(svc.landStack({ actor, repoId, stackId: stack.stackId, message: "publish revision" }))
  return { svc, base, stack, ref, save, read, head, history, rebase, land }
}

it("new workspace heads start at the chosen revision without claiming existing commits", async () => {
  const { stack, head, ref, base } = await session()
  expect(stack).toMatchObject({ displayName: "revision", baseRef: "main", baseCommitId: base.commitId, commitIds: [] })
  expect(await head(ref)).toBe(base.commitId)
})

it("separate edits append to the workspace history without moving the base", async () => {
  const { save, ref, head, base, history } = await session()
  const first = await save(ref, "create section", folder("docs/v2"))
  const second = await save(ref, "publish link", link("docs/v2"))
  expect(second.parentIds).toEqual([first.commitId])
  expect((await history()).commitIds).toEqual([first.commitId, second.commitId])
  expect(await head("main")).toBe(base.commitId)
})

it("reading an earlier revision after a subtree deletion retains its empty folders", async () => {
  const { save, ref, read, base } = await session()
  const erased = await save(ref, "remove docs", { op: "tombstone", path: "docs" })
  expect((await read(erased.commitId)).map(e => e.path)).toEqual(["current"])
  expect((await read(base.commitId)).map(e => e.path)).toEqual(["current", "docs", "docs/v1"])
})

it("the binary tree view agrees with the object view after editing multilingual paths", async () => {
  const { svc, save, ref, read } = await session()
  const tip = await save(ref, "translate", folder("docs/翻訳"), link("docs/翻訳"))
  const encoded = await run(svc.getTreeSfs1(actor, repoId, tip.commitId))
  expect(decodeSfs1Manifest(encoded)).toEqual(await read(tip.commitId))
})

it("a rebase against an unchanged base keeps the whole edit series", async () => {
  const { save, head, ref, rebase, history } = await session()
  await save(ref, "alpha", folder("alpha"))
  const tip = await save(ref, "beta", folder("beta"))
  const before = await history()
  expect(await rebase()).toEqual(before)
  expect(await head(ref)).toBe(tip.commitId)
})

it("rebasing onto an advanced base attaches one combined revision to the new parent", async () => {
  const { svc, save, ref, rebase, head, read } = await session()
  await save(ref, "new docs", folder("docs/v2"))
  await save(ref, "update link", link("docs/v2"))
  const advanced = await save("main", "new folder", folder("examples"))
  const rebased = await rebase()
  const tip = await head(ref)
  expect(rebased).toMatchObject({ baseCommitId: advanced.commitId, commitIds: [tip], status: "open" })
  expect((await run(svc.getCommit(actor, repoId, tip))).parentIds).toEqual([advanced.commitId])
  expect((await read(tip)).map(e => e.path)).toEqual(["current", "docs", "docs/v1", "docs/v2", "examples"])
})

it("matching link updates converge without duplicating their destination", async () => {
  const { save, ref, head, read, rebase } = await session()
  await save(ref, "draft", folder("docs/v2"), link("docs/v2"))
  const upstream = await save("main", "also publish", folder("docs/v2"), link("docs/v2"))
  await rebase()
  expect(await read(await head(ref))).toEqual(await read(upstream.commitId))
})

it("conflicting link changes preserve the original stack and upstream revisions", async () => {
  const { save, ref, head, rebase, history } = await session()
  const tip = await save(ref, "draft", link("draft"))
  const upstream = await save("main", "public", link("public"))
  const before = await history()
  await expect(rebase()).rejects.toMatchObject({ conflicts: ["current(modify-modify)"] })
  expect(await history()).toEqual(before)
  expect(await head(ref)).toBe(tip.commitId)
  expect(await head("main")).toBe(upstream.commitId)
})

it("an edit after rebase extends the rewritten series instead of the old one", async () => {
  const { save, ref, history, head, rebase } = await session()
  await save(ref, "draft", folder("draft"))
  await save("main", "release", folder("release"))
  await rebase()
  const rewritten = await head(ref)
  const last = await save(ref, "append", folder("appendix"))
  expect(last.parentIds).toEqual([rewritten])
  expect((await history()).commitIds).toEqual([rewritten, last.commitId])
})

it("landing publishes the edited snapshot with the chosen message and a single base parent", async () => {
  const { save, ref, base, land, read, head, history } = await session()
  const tip = await save(ref, "prepare", folder("reference"))
  const landed = await land()
  expect(landed).toMatchObject({ message: "publish revision", parentIds: [base.commitId] })
  expect(await read(landed.commitId)).toEqual(await read(tip.commitId))
  expect(await head("main")).toBe(landed.commitId)
  expect((await history()).status).toBe("landed")
})

it("a stale landing can be retried after incorporating independent upstream edits", async () => {
  const { save, ref, rebase, land, read } = await session()
  await save(ref, "manual", folder("manual"))
  const upstream = await save("main", "examples", folder("examples"))
  await expect(land()).rejects.toMatchObject({ _tag: "HubConflictError", actual: upstream.commitId })
  await rebase()
  const published = await land()
  expect(published.parentIds).toEqual([upstream.commitId])
  expect((await read(published.commitId)).map(e => e.path)).toEqual(["current", "docs", "docs/v1", "examples", "manual"])
})
