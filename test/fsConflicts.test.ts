/** An earlier conflict must not hide a later file/directory clash. */
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { call, startHub, type TestHub } from "./support/fsHarness.ts"
import { Client } from "./support/fsWorld.ts"

const ada = { actor: "ada" }
const run = Effect.runPromise
let hub: TestHub
let serial = 0
beforeAll(async () => { hub = await startHub() })
afterAll(async () => { await hub.close() })

async function divergent(root: string, name: string, swap: boolean, count: number) {
  const client = new Client()
  const project = "ada/p" + ++serial
  const shared = root + name
  const paths = Array.from({ length: count }, (_, i) => root + "middle" + i)
  const side = (suffix: string, content: string) => Object.fromEntries(paths.map(path => [path + suffix, content]))
  const base = client.commit({ [shared]: "base", ...side("/old", "old") }, [])
  const file = client.commit({ [shared]: "ours", ...side("", "file") }, [base])
  const folder = client.commit({ [shared]: "theirs", ...side("/new", "new") }, [base])
  const ours = swap ? folder : file
  const main = swap ? file : folder
  await run(hub.fs.createProject(ada, { project, requestId: project.split("/")[1]! }))
  for (const [branch, head] of Object.entries({ main, b: ours })) {
    await run(hub.fs.uploadPack(ada, project, client.pack(head)))
    await run(hub.fs.push(ada, project, branch, { expectedHead: null, head }))
  }
  const expected = [shared + " both_modified", ...paths.map(path => path + " type_changed")].sort()
  return { project, main, ours, expected }
}

describe("independent path conflicts", () => {
  for (const root of ["", "nested/"]) {
    for (const name of ["a", "z"]) {
      for (const swap of [false, true]) {
        it("reports the folder clash alongside " + root + name + (swap ? " with the file upstream" : " with the file locally"), async () => {
          const { project, ours, main, expected } = await divergent(root, name, swap, 1)
          const path = "/projects/" + project + "/branches/"
          for (const dryRun of [true, false]) {
            const response = await call(hub, "ada", "POST", path + "b/update", { expectedHead: ours, dryRun })
            expect(response.status).toBe(409)
            expect(response.json.code).toBe("merge_conflict")
            const { total, conflicts } = response.json.details
            expect(conflicts.map((c: { path: string; reason: string }) => c.path + " " + c.reason).sort()).toEqual(expected)
            expect(total).toBe(expected.length)
          }
          expect((await call(hub, "ada", "GET", path + "b")).json.head).toBe(ours)
          expect((await call(hub, "ada", "GET", path + "main")).json.head).toBe(main)
        })
      }
    }
  }

  it.each([false, true])("keeps the full count for several separate folder clashes (swap %s)", async (swap) => {
    const { project, ours, expected } = await divergent("one/two/", "a", swap, 12)
    const response = await call(hub, "ada", "POST", "/projects/" + project + "/branches/b/update", { expectedHead: ours })
    expect(response.status).toBe(409)
    expect(response.json.details.total).toBe(expected.length)
    expect(response.json.details.conflicts.map((c: { path: string; reason: string }) => c.path + " " + c.reason).sort()).toEqual(expected)
  })
})

it("counts all conflicts when the response stops at a thousand entries", async () => {
  const { project, ours, expected } = await divergent("", "a", false, 1_001)
  const response = await call(hub, "ada", "POST", "/projects/" + project + "/branches/b/update", { expectedHead: ours, dryRun: true })
  expect(response.status).toBe(409)
  expect(response.json.details.total).toBe(expected.length)
  const paths = response.json.details.conflicts.map((c: { path: string }) => c.path)
  expect(paths).toHaveLength(1_000)
  expect(new Set(paths).size).toBe(1_000)
})
