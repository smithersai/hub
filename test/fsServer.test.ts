/** What the server does on its own: flush what it saved. */
import * as nodeFs from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import { afterAll, describe, expect, it } from "vitest"
import { PackStore, PackStoreDisk } from "../src/index.ts"
import { openHubSqlite } from "../src/internal/sqlite.ts"
import { removeTempDirs, tempDir } from "./support/fsHarness.ts"

afterAll(removeTempDirs)

describe("a power loss after an answer", () => {
  it("finds the pack: its file is flushed before its name, and every new folder up to an old one", async () => {
    const dir = tempDir()
    const put = (id: string, bytes: Uint8Array) =>
      Effect.runPromise(Effect.provide(Effect.flatMap(PackStore, (packs) => packs.put("ada", id, bytes)), PackStoreDisk(nodePath.join(dir, "state/packs"))))
    const real = { ...nodeFs }
    const names = new Map<number, string>()
    const log: Array<string> = []
    const fs = createRequire(import.meta.url)("node:fs") as Record<string, unknown>
    fs["openSync"] = (path: string, ...rest: Array<never>) => {
      const fd = real.openSync(path, ...(rest as [never]))
      names.set(fd, path)
      return fd
    }
    fs["fsyncSync"] = (fd: number) => {
      log.push(`sync ${nodePath.relative(dir, names.get(fd)!)}`)
      real.fsyncSync(fd)
    }
    fs["renameSync"] = (from: string, to: string) => {
      log.push(`rename ${nodePath.relative(dir, to)}`)
      real.renameSync(from, to)
    }
    syncBuiltinESMExports()
    const id = `abcd${"0".repeat(60)}`
    try {
      await put(id, new Uint8Array([1, 2, 3]))
      expect(log[0]).toMatch(new RegExp(`^sync state/packs/ada/ab/cd/${id}\\..*\\.tmp$`))
      expect(log.slice(1)).toEqual([`rename state/packs/ada/ab/cd/${id}`, "sync state/packs/ada/ab/cd", "sync state/packs/ada/ab", "sync state/packs/ada", "sync state/packs", "sync state", "sync "])
      log.length = 0
      // A process that died after making the folder flushed nothing, so the next one flushes it again.
      await put(id.replace("a", "b"), new Uint8Array([4]))
      expect(log).toContain("sync state/packs")
      expect(log).toContain("sync state")
    } finally {
      Object.assign(fs, { openSync: real.openSync, fsyncSync: real.fsyncSync, renameSync: real.renameSync })
      syncBuiltinESMExports()
    }
  })
  it("finds the metadata: SQLite flushes each commit", () => {
    const { db, close } = openHubSqlite(nodePath.join(tempDir(), "meta.db"))
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 })
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
    close()
  })
})
