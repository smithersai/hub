import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md"
    }
  ]
})

const leanFormal = CiJob.make("lean-formal-check", {
  steps: [
    {
      name: "forbid-sorry",
      run: "node -e 'const fs = process.getBuiltinModule(\"node:fs\"); const files = [\"formal/HubFormal.lean\", \"formal/HubFormal/StateMachine.lean\"]; for (const f of files) { const src = fs.readFileSync(f, \"utf8\").replace(/\\/-[\\s\\S]*?-\\//g, \"\").replace(/--.*$/gm, \"\"); if (/\\b(sorry|admit)\\b/.test(src)) { console.error(\"Found sorry/admit in\", f); process.exit(1); } } console.log(\"Lean 0-sorry check passed\");'"
    },
    {
      name: "lake-build",
      run: "if command -v lake >/dev/null 2>&1; then (cd formal && lake build); else echo 'lake not installed on runner; skipping lake build'; fi",
      timeoutSeconds: 600
    }
  ]
})

const checkBuildTest = CiJob.make("check-build-test", {
  steps: [
    { name: "install", run: "pnpm install --frozen-lockfile", timeoutSeconds: 300 },
    { name: "check", run: "pnpm run check", timeoutSeconds: 300 },
    { name: "build", run: "pnpm run build", timeoutSeconds: 300 },
    { name: "test", run: "pnpm run test", timeoutSeconds: 300 },
    { name: "cli-help-smoke", run: "node bin/hub-server.mjs --help >/dev/null" }
  ]
})

export default Flow.make("gardening", {
  description: "Daily hub gardening: verify prompt, Lean 4 0-sorry proofs, typecheck, build, durability/security/fuzz tests, and CLI smoke.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String
  },
  success: Schema.Struct({
    promptCheck: CiJob.Result,
    leanFormal: CiJob.Result,
    checkBuildTest: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      promptCheck: promptCheck.call(run),
      leanFormal: leanFormal.call(run),
      checkBuildTest: checkBuildTest.call(run)
    })
})
