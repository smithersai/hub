/** What the server does on its own: hold a bounded amount of memory, collect on a schedule, and flush what it saved. */
import * as nodeFs from "node:fs"
import * as nodeHttp from "node:http"
import { createRequire, syncBuiltinESMExports } from "node:module"
import * as nodePath from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_FS_LIMITS, Hub, HubFs, PackStore, PackStoreDisk, startNodeHubServer, WORKER_FS_LIMITS, workerFsLimits } from "../src/index.ts"
import { openHubSqlite } from "../src/internal/sqlite.ts"
import { call, newProject, removeTempDirs, Repo, save, SECRET, startHub, tempDir, token } from "./support/fsHarness.ts"
import { openFs, Stores } from "./support/fsWorld.ts"

afterAll(removeTempDirs)
const until = async (done: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (await done()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("it never happened")
}

describe("uploads at once", () => {
  const setup = async () => {
    const fs = await openFs(new Stores(), { bytesAtOnce: 400, packBytes: 100, partBytes: 50 })
    for (const actor of ["ada", "bob", "cal", "dee", "eli"]) await Effect.runPromise(fs.createProject({ actor }, { project: `${actor}/p`, requestId: "p" }))
    const gate = Deferred.makeUnsafe<void>()
    const running: Array<string> = []
    const start = (actor: string, bytes: number, project = `${actor}/p`) => Effect.runFork(fs.reserve({ actor }, project, bytes, Effect.andThen(Effect.sync(() => void running.push(actor)), Deferred.await(gate))))
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
    return { fs, gate, running, start, settle }
  }
  it("wait for room, and take it as soon as one ends or is given up", async () => {
    const { gate, running, start, settle } = await setup()
    const held = ["ada", "bob", "cal", "dee"].map((actor) => start(actor, 100))
    const waiting = start("eli", 100)
    await settle()
    expect(running).toEqual(["ada", "bob", "cal", "dee"])
    await Effect.runPromise(Fiber.interrupt(held[0]!))
    await settle()
    expect(running).toEqual(["ada", "bob", "cal", "dee", "eli"])
    Effect.runSync(Deferred.succeed(gate, undefined))
    await Effect.runPromise(Fiber.join(waiting))
  })
  it("leave room for others when one person starts many", async () => {
    const { gate, running, start, settle } = await setup()
    const many = Array.from({ length: 20 }, () => start("ada", 50))
    await settle()
    expect(running).toEqual(["ada", "ada"])
    start("bob", 100)
    await settle()
    expect(running).toEqual(["ada", "ada", "bob"])
    Effect.runSync(Deferred.succeed(gate, undefined))
    for (const fiber of many) await Effect.runPromise(Fiber.join(fiber))
  })
  it("are refused without waiting when the caller may not upload there", async () => {
    const { running, start, settle } = await setup()
    for (const actor of ["ada", "bob", "cal", "dee"]) start(actor, 100)
    await settle()
    const refused = await Effect.runPromise(Effect.flip(Fiber.join(start("eli", 100, "ada/p"))))
    expect(refused).toMatchObject({ code: "project_not_found" })
    expect(running).toHaveLength(4)
  })
})

describe("a refused upload", () => {
  it("leaves its connection ready for the next request, whether or not the body was read", async () => {
    const hub = await startHub({ dir: tempDir() })
    const { hostname, port } = new URL(hub.url)
    const agent = new nodeHttp.Agent({ keepAlive: true, maxSockets: 1 })
    const send = (method: string, path: string, body?: Buffer) =>
      new Promise<[number | undefined, boolean]>((resolve, reject) => {
        const request = nodeHttp.request({ hostname, port, method, path, agent, headers: body === undefined ? {} : { "content-length": body.length } }, (response) => {
          response.resume()
          response.on("end", () => resolve([response.statusCode, request.reusedSocket]))
        })
        request.on("error", reject)
        request.setTimeout(3_000, () => request.destroy(new Error(`no answer to ${method} ${path}`)))
        request.end(body)
      })
    await send("GET", "/v1/health")
    // Node's client drops a connection whose answer comes before all of a large body is sent, so 8 MB is only answered.
    for (const [size, reused] of [[1_000, true], [300_000, true], [8_000_000, false]] as const) {
      for (const [path, status] of [["/v1/fs/projects/ada/p/packs", 401], ["/v1/git/ada/p.git/git-receive-pack", 401], ["/v1/repos/ada/p/commits", 401]] as const) {
        expect([path, size, (await send("POST", path, Buffer.alloc(size)))[0]]).toEqual([path, size, status])
        const [next, same] = await send("GET", "/v1/health")
        expect([path, size, next, same || !reused]).toEqual([path, size, 200, true])
      }
    }
    agent.destroy()
    await hub.close()
  })
})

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

describe("the limits of a Worker", () => {
  it("stay in force beside the ones a deployment changes", () => {
    expect(workerFsLimits({ packBytes: 8 << 20 })).toEqual({ ...WORKER_FS_LIMITS, packBytes: 8 << 20 })
    for (const [name, value] of Object.entries(WORKER_FS_LIMITS)) expect([name, value <= DEFAULT_FS_LIMITS[name as keyof typeof WORKER_FS_LIMITS]]).toEqual([name, true])
  })
})

describe("scheduled collection", () => {
  it("runs at start and again while the server is up, with nobody asking, and stops with it", async () => {
    const dir = tempDir()
    const db = new DatabaseSync(nodePath.join(dir, "meta.db"))
    const objects = () => (db.prepare("SELECT count(*) AS n FROM kv WHERE namespace = 'fs_object'").get() as { n: number }).n
    const age = () => db.exec("UPDATE kv SET value_json = json_set(value_json, '$.at', 1) WHERE namespace IN ('fs_object', 'fs_pack')")
    const hub = await startHub({ dir, collectEveryMs: 50 })
    db.exec("PRAGMA busy_timeout = 5000")
    const stray = async (project: string) => {
      const repo = new Repo()
      await save(hub, "ada", project, "main", repo, null, repo.commit({ kept: project }))
      const kept = objects()
      await call(hub, "ada", "POST", `/projects/${project}/packs`, repo.pack(repo.commit({ stray: project })))
      expect(objects()).toBeGreaterThan(kept)
      return kept
    }
    // Two projects, one after the other, so it is no single pass at start.
    for (const project of ["ada/one", "ada/two"]) {
      await newProject(hub, "ada", project)
      const kept = await stray(project)
      age()
      await until(async () => objects() === kept)
    }
    expect((await call(hub, "ada", "GET", "/projects/ada/one/branches/main")).status).toBe(200)
    await hub.close()
    age()

    const later = await startHub({ dir })
    const repo = new Repo()
    await call(later, "ada", "POST", "/projects/ada/two/packs", repo.pack(repo.commit({ last: "x" })))
    const full = objects()
    age()
    await later.close()
    expect(objects()).toBe(full)
    // The next start collects at once, though its schedule is six hours. A damaged project does not stop the one after it.
    db.exec("DELETE FROM kv WHERE namespace = 'fs_state' AND key = 'ada/one'")
    const last = await startHub({ dir })
    await until(async () => objects() < full)
    await last.close()
    db.close()
  }, 30_000)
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
