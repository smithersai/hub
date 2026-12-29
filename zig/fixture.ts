import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { vi } from "vitest"

function audit(dir: string, account: string) {
  const db = new DatabaseSync(join(dir, "hub-zig.db"), { readOnly: true })
  try {
    const totals = { account, uniqueBytes: 0, metadataBytes: 0, files: 0, metadataObjects: 0 }
    const rows = db.prepare("SELECT DISTINCT oid,kind,data FROM objects JOIN grants USING(account,oid) WHERE account=?")
    for (const { kind, data } of rows.iterate(account)) {
      if (!(data instanceof Uint8Array)) throw new Error("Invalid stored object")
      totals.uniqueBytes += data.length
      if (kind === "blob") totals.files++
      else {
        totals.metadataBytes += data.length
        totals.metadataObjects++
      }
    }
    return totals
  } finally {
    db.close()
  }
}

vi.mock("../test/support/fsHarness.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../test/support/fsHarness.ts")>()
  return {
    ...original,
    async startHub({ dir }: { dir: string }) {
      const child = spawn(process.env["HUB_ZIG"] ?? "zig-out/bin/smithers-hub", ["--dir", dir, "--port", "0"], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env, SMITHERS_HUB_AUTH_SECRET: original.SECRET }
      })
      const lines = createInterface({ input: child.stdout })
      const done = once(child, "exit")
      const [line] = await Promise.race([
        once(lines, "line"),
        done.then(() => { throw new Error("Zig daemon exited before readiness") })
      ])
      const { url } = JSON.parse(line) as { url: string }
      return {
        url,
        async grant(actor: string, project: string, target: string, role: string) {
          const reply = await original.call({ url }, actor, "PUT", `/projects/${project}/members/${target}`, { role })
          if (reply.status !== 200) throw new Error("Grant failed")
        },
        fs: { auditUsage: (account: string) => () => audit(dir, account) },
        run: async (operation: () => unknown) => operation(),
        async close() {
          child.kill()
          await done
          lines.close()
        }
      }
    }
  }
})
