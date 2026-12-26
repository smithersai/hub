/** Which file names a tree may have, with Git's own check as the judge. */
import { spawnSync } from "node:child_process"
import * as nodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { encodeTree, GitDataError, parseTree } from "../src/internal/gitObject.ts"
import { removeTempDirs, Repo } from "./support/fsHarness.ts"
import { rng } from "./support/random.ts"

afterAll(removeTempDirs)
const oid = "1".repeat(40)

const refused = (name: string, mode: number): boolean => {
  try {
    parseTree(encodeTree([{ name, mode, oid }]))
    return false
  } catch (e) {
    if (e instanceof GitDataError && e.code === "unsupported_path") return true
    throw e
  }
}

/** Git decides on names as it adds them to an index, so ask it to. One bad name fails its own call only. */
const gitRefuses = (repo: Repo, name: string, mode: number): boolean => {
  const line = `${mode.toString(8)} ${oid}\t${name}\0`
  const result = spawnSync("git", ["-c", "core.protectHFS=true", "-c", "core.protectNTFS=true", "update-index", "-z", "--index-info"], {
    cwd: repo.dir,
    env: { PATH: process.env["PATH"], HOME: repo.dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_INDEX_FILE: nodePath.join(repo.dir, ".git/try-index") },
    input: line
  })
  const out = `${result.stderr}`
  // `--index-info` ignores a bad path with a message rather than failing.
  return result.status !== 0 || /[Ii]gnoring path|Invalid path|malformed/.test(out)
}

const REFUSED = [".git", ".GIT", ".Git", ".git ", ".git.", ".git. .", "git~1", "GIT~1", "git~1 ", ".g\u200cit", "\ufeff.git", ".gi\u206at", ".git::$INDEX_ALLOCATION", ".git:x", "git~1:x", "a\\..\\..\\b", "a\\b", "\\", ".", ".."]
const ACCEPTED = [".gitignore", ".gitmodules", "git~2", "git~10", "git", ".gitx", "x.git", ".git-old", "..a", "...", "a:b", "aux", "con.txt", "a ", "a.", "\u200c", "README", "é", "e\u0301", "gitmod~1", " .git", "-", "~"]
const SYMLINKS = [".gitmodules", ".GITMODULES", ".gitmodules ", ".gitmodules::$DATA", ".gitm\u200codules", "gitmod~1", "GITMOD~4", "gi7eba~1", "gi7eb~10", "g~100000", "~1000000"]

describe("file names", () => {
  it("refuses what Git refuses with both protections on, and nothing else", () => {
    const repo = new Repo()
    for (const [names, mode, want] of [[REFUSED, 0o040000, true], [REFUSED, 0o100644, true], [ACCEPTED, 0o100644, false], [SYMLINKS, 0o120000, true], [SYMLINKS, 0o100644, false]] as const) {
      for (const name of names) {
        expect([name, mode, refused(name, mode)]).toEqual([name, mode, want])
        // Git cannot be asked about a folder, since its index holds only files. Only Git for Windows
        // refuses every backslash, where it separates folders, so this one is stricter than Git here.
        if (mode !== 0o040000 && !name.includes("\\")) expect([name, mode, "git", gitRefuses(repo, name, mode)]).toEqual([name, mode, "git", want])
      }
    }
  })
  it("agrees with Git on names built from the pieces that matter", () => {
    const repo = new Repo()
    const random = rng(11)
    const pieces = [".", "g", "G", "i", "I", "t", "git", ".git", "~", "1", "2", " ", ":", "\u200c", "\u202e", "\ufeff", "modules", "gitmod", "7eba", "$DATA", "x", "é"]
    const disagreed: Array<unknown> = []
    let bad = 0
    for (let i = 0; i < 600; i++) {
      const name = Array.from({ length: 1 + random.int(4) }, () => random.pick(pieces)).join("")
      const mode = random.pick([0o100644, 0o120000])
      const ours = refused(name, mode)
      if (ours) bad++
      if (ours !== gitRefuses(repo, name, mode)) disagreed.push([name, mode.toString(8), ours])
    }
    expect(disagreed).toEqual([])
    expect(bad).toBeGreaterThan(10)
  }, 120_000)
  // Legal in Git, and one file on a Mac. `docs/fs-protocol.md` tells the daemon to handle it.
  it("accepts two names that differ only by case or Unicode form", () => {
    for (const pair of [["README", "readme"], ["e\u0301", "\u00e9"]]) {
      const items = pair.map((name) => ({ name, mode: 0o100644, oid }))
      expect(parseTree(encodeTree(items)).map((item) => item.name)).toEqual(pair)
    }
  })
})

describe("file name ordering", () => {
  it("sorts BMP and supplementary plane names in UTF-8 byte order", () => {
    const items = ["\u{10000}", "\ue000"].map((name) => ({ name, mode: 0o100644, oid }))
    expect(parseTree(encodeTree(items)).map((item) => item.name)).toEqual(["\ue000", "\u{10000}"])
  })
})
