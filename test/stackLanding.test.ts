/** Pause after staging the immutable snapshot, immediately before publishing the landing. */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import { Hub, HubLive, ObjectStoreMemory, type RefRecord, type StackRecord } from "../src/index.ts"
import { removeTempDirs, startHub, tempDir } from "./support/fsHarness.ts"
import { Stores } from "./support/fsWorld.ts"

const run = Effect.runPromise
const actor = "ada"
const repoId = "landing/app"

async function setup() {
  const stores = new Stores()
  const layer = HubLive.pipe(Layer.provide(Layer.mergeAll(stores.layer, ObjectStoreMemory())))
  const svc = Context.get(await run(Effect.scoped(Layer.build(layer))), Hub)
  await run(svc.createRepo({ actor, org: "landing", name: "app" }))
  const parent = await run(svc.createStack({ actor, repoId }))
  const child = await run(svc.createStack({ actor, repoId, baseRef: parent.headRef }))
  const tip = await run(svc.commit({ actor, repoId, targetRef: child.headRef, message: "edit", delta: [] }))
  const land = () => run(svc.landStack({ actor, repoId, stackId: child.stackId }))
  const state = () => run(svc.getStack(actor, repoId, child.stackId))
  const target = async () => (await run(svc.resolveRef(actor, repoId, parent.headRef))).commitId
  const update = (ns: string, id: string, values: Partial<StackRecord> | Partial<RefRecord>) => {
    const key = ns + "\u0000" + repoId + ":" + id
    stores.meta.set(key, JSON.stringify({ ...JSON.parse(stores.meta.get(key)!), ...values }))
  }
  function intervene(change: () => void) {
    const staged = stores.writes + 1
    stores.pause = () => Effect.sync(() => {
      if (stores.writes !== staged) return
      stores.pause = undefined
      change()
    })
  }
  return { parent, child, tip, stores, land, state, target, update, intervene }
}

describe("stack publication", () => {
  it.each(["head", "target", "child", "parent", "rebase"] as const)("rejects stale %s at publication", async (row) => {
    const { child, parent, stores, land, state, target, update, intervene } = await setup()
    const before = await target()
    intervene(() => {
      switch (row) {
        case "head": return update("ref", child.headRef, { commitId: before })
        case "target": return update("ref", parent.headRef, { commitId: "advanced" })
        case "child": return update("stack", child.stackId, { status: "abandoned" })
        case "parent": return update("stack", parent.stackId, { status: "landed" })
        case "rebase": return update("stack", child.stackId, { baseCommitId: "changed" })
      }
    })
    await expect(land()).rejects.toMatchObject({ _tag: "HubConflictError" })
    expect(stores.pause).toBeUndefined()
    expect(await target()).toBe(row === "target" ? "advanced" : before)
    expect((await state()).status).toBe(row === "child" ? "abandoned" : "open")
  })

  it.each(["before", "after"] as const)("survives a lost write %s publication without splitting ref and status", async (when) => {
    const { child, stores, land, state, target } = await setup()
    const before = await target()
    stores.fuse = { n: stores.writes + 2, when }
    await expect(land()).rejects.toMatchObject({ _tag: "HubStorageError" })
    const published = (await target()) !== before
    expect(published).toBe(when === "after")
    expect((await state()).status).toBe(published ? "landed" : "open")
    if (published) await expect(land()).rejects.toMatchObject({ _tag: "HubConflictError" })
    else expect((await land()).parentIds).toEqual([child.baseCommitId])
  })

  it.each(["abandoned", "landed"] as const)("refuses a previously %s parent before staging", async (status) => {
    const { parent, stores, land, update } = await setup()
    update("stack", parent.stackId, { status })
    const writes = stores.writes
    await expect(land()).rejects.toMatchObject({ _tag: "HubConflictError" })
    expect(stores.writes).toBe(writes)
  })

  it("changes the parent ref and both stack records in one transaction", async () => {
    const { parent, child, tip, stores, land, state } = await setup()
    const writes: string[][] = []
    stores.committing = (tx) => writes.push(tx.writes.map((w) => w.key).sort())
    await land()
    expect(writes).toEqual([[parent.headRef, parent.stackId, child.stackId].map((id) => repoId + ":" + id).sort()])
    expect((await state()).commitIds).toEqual([tip.commitId])
  })
})

function orders(levels: number[]): number[][] {
  if (!levels.length) return [[]]
  return levels.flatMap((level) => orders(levels.filter((other) => other !== level)).map((rest) => [level, ...rest]))
}

it("matches the open-parent rule in all 24 orders of a four-level SQLite stack", async () => {
  const dir = tempDir()
  const server = await startHub({ dir })
  const svc = server.vcs
  try {
    for (const order of orders([0, 1, 2, 3])) {
      const name = "p" + order.join("")
      const repoId = "landing/" + name
      await server.legacy(actor, "landing", name)
      const chain: StackRecord[] = []
      let baseRef = "main"
      for (let i = 0; i < order.length; i++) {
        const stack = await run(svc.createStack({ actor, repoId, baseRef }))
        chain.push(stack)
        baseRef = stack.headRef
        await run(svc.commit({ actor, repoId, targetRef: baseRef, message: name, delta: [{ op: "mkdir", path: "level" + i }] }))
      }
      const closed = new Set<number>()
      // Each level initially contains its own directory and every ancestor's.
      const depth = [0, 1, 2, 3, 4]
      for (const i of order) {
        const stackId = chain[i]!.stackId
        const result = run(svc.landStack({ actor, repoId, stackId }))
        if (closed.has(i - 1)) {
          await expect(result).rejects.toMatchObject({ _tag: "HubConflictError" })
        } else {
          await result
          closed.add(i)
          depth[i] = depth[i + 1]!
        }
        expect((await run(svc.getStack(actor, repoId, stackId))).status).toBe(closed.has(i) ? "landed" : "open")
      }
      const refs = ["main", ...chain.map((s) => s.headRef)]
      for (const [n, ref] of refs.entries()) {
        const tip = await run(svc.resolveRef(actor, repoId, ref))
        const tree = await run(svc.getTree(actor, repoId, tip.commitId))
        expect(tree.map((e) => e.path)).toEqual(Array.from({ length: depth[n]! }, (_, j) => "level" + j))
      }
    }
  } finally {
    await server.close()
    removeTempDirs()
  }
})
