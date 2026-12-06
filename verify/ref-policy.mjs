import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { canWriteRef } from "../dist/esm/internal/refPolicy.js"

const vectors = []
for (let i = 0; i < 128; i++) {
  const actor = `user-${i}`
  const own = `stacks/${actor}/change`
  const branch = i % 2 ? own : `release/${i}`
  for (const role of ["maintainer", "contributor", "viewer"]) {
    for (const ref of [branch, `refs/heads/${branch}`, own, `stacks/${actor}0/change`, `stacks/${actor}`, "topic"]) {
      vectors.push([actor, role, branch, ref])
    }
  }
}
const result = spawnSync("lake", ["env", "lean", "--run", "PolicyOracle.lean"], {
  cwd: "formal", encoding: "utf8", input: vectors.map(v => v.join("\t")).join("\n") + "\n"
})
assert.equal(result.status, 0, result.stderr + result.stdout)
const answers = result.stdout.trimEnd().split("\n")
assert.equal(answers.length, vectors.length)
for (const [i, vector] of vectors.entries()) {
  assert.equal(String(canWriteRef(...vector)), answers[i], vector.join(" "))
}
console.log(`Matched ${vectors.length} policy vectors`)
