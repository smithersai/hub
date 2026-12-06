import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const leanVerify = CiJob.make("lean-zero-sorry", {
  steps: [
    {
      name: "forbid-sorry-and-admit",
      run: "python3 scripts/check-lean.py"
    },
    {
      name: "lake-build",
      run: "if command -v lake >/dev/null 2>&1; then (cd formal && lake build); else echo 'lake not installed on runner; skipping lake build'; fi",
      timeoutSeconds: 600
    }
  ]
})

const durabilityAndSecurity = CiJob.make("durability-and-security-tests", {
  needs: ["lean-zero-sorry"],
  steps: [
    { name: "install", run: "pnpm install --frozen-lockfile", timeoutSeconds: 300 },
    { name: "vibelang-check", run: "pnpm run check", timeoutSeconds: 300 },
    { name: "build", run: "pnpm run build", timeoutSeconds: 300 },
    { name: "durability-security-fuzz", run: "pnpm run test", timeoutSeconds: 300 },
    { name: "cli-help-smoke", run: "node bin/hub-server.mjs --help >/dev/null" }
  ]
})

export default Flow.make("formal-verify", {
  description: "Formal verification for hub: Lean 4 0-sorry state-machine proof build plus durability, ACL security, and stateful fuzz tests.",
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
    leanVerify: CiJob.Result,
    durabilityAndSecurity: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      leanVerify: leanVerify.call(run),
      durabilityAndSecurity: durabilityAndSecurity.call(run)
    })
})
