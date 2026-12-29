import { bindings, defineConfig, defineContainer, exports } from "cf/config"
import * as entrypoint from "./worker.ts" with { type: "cf-worker" }

const hub = defineContainer({
  name: "grove-hub-preview",
  schedulingPolicy: "durable-object",
  images: { hub: { dockerfile: "./Containerfile", buildContext: "./image" } }
})
const sandbox = defineContainer({
  name: "grove-execution-preview",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "./Sandboxfile", buildContext: "./image" } }
})

export default defineConfig({
  worker: {
    name: "grove-preview",
    entrypoint,
    compatibilityDate: "2026-12-28",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      GROVE_DISPOSABLE_PREVIEW: bindings.secret(),
      SMITHERS_HUB_AUTH_SECRET: bindings.secret(),
      GROVE_SANDBOX_TOKEN: bindings.secret()
    },
    exports: {
      HubContainer: exports.durableObject({ storage: "sqlite", container: hub }),
      GroveSandbox: exports.durableObject({ storage: "sqlite", container: sandbox })
    }
  },
  containers: [hub, sandbox]
})
