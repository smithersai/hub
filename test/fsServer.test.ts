/** What the server does on its own: answer for its own bugs, and flush what it saved. */
import * as nodeFs from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import * as nodePath from "node:path"
import * as Effect from "effect/Effect"
import { afterAll, describe, expect, it } from "vitest"
import { Hub, HubFs, PackStore, PackStoreDisk, startNodeHubServer } from "../src/index.ts"
import { openHubSqlite } from "../src/internal/sqlite.ts"
import { call, removeTempDirs, SECRET, startHub, tempDir, token } from "./support/fsHarness.ts"

afterAll(removeTempDirs)

describe("a bug inside", () => {
  it("is answered in fixed words, and its own words stay inside", async () => {
    const real = await startHub({ dir: tempDir() })
    const bug = Effect.die(new TypeError("cannot read /srv/hub/secret-path of ada"))
    const server = await Effect.runPromise(
      startNodeHubServer(0, "127.0.0.1", { authSecret: SECRET }).pipe(
        Effect.provideService(HubFs, Object.assign({}, real.fs, { getProject: () => bug })),
        Effect.provideService(Hub, Object.assign({}, real.vcs, { listRepos: () => bug }))
      )
    )
    const ask = async (path: string) => {
      const r = await fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${token("ada")}` } })
      return [r.status, r.headers.get("x-sfs-protocol"), await r.json()]
    }
    const error = "The Hub could not answer this request."
    for (const path of ["/v1/fs/projects/ada/p", "/v1/git/ada/p.git/info/refs?service=git-upload-pack"]) {
      expect([path, ...(await ask(path))]).toEqual([path, 500, "1", { error, tag: "FsError", code: "internal", retryable: false, details: {} }])
    }
    expect(await ask("/v1/repos")).toEqual([500, null, { error }])
    await server.close()
    await real.close()
  })
})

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
