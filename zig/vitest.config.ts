import { defineConfig, mergeConfig } from "vitest/config"
import original from "../vitest.config.ts"

// Run the repository's original FS contract and real Git clients unchanged.
// The only fixture override is the server launched in startHub.
export default mergeConfig(original, defineConfig({
  test: { setupFiles: ["zig/fixture.ts"] }
}))
