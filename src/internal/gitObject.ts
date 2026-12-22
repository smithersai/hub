/**
 * Pure Git object parsing and encoding over raw bytes.
 *
 * Objects are kept verbatim, so nothing here normalizes: parsers read structure
 * and refuse what the Hub cannot serve as files. `GitFormat.ts` hashes.
 */
import { gitObjectHash } from "../GitFormat.ts"
import { isRefusedName, MAX_NAME_BYTES } from "./gitName.ts"

export type GitKind = "blob" | "tree" | "commit" | "tag"

export const MODE_TREE = 0o040000
export const MODE_FILE = 0o100644
export const MODE_SYMLINK = 0o120000
export const MODE_SUBMODULE = 0o160000

export interface TreeItem {
  readonly name: string
  readonly mode: number
  readonly oid: string
}

export interface GitPerson {
  readonly name: string
  readonly email: string
  readonly at: number
  readonly timezone: string
}

export interface ParsedCommit {
  readonly tree: string
  readonly parents: ReadonlyArray<string>
  readonly author: GitPerson
  readonly committer: GitPerson
  readonly message: string
}

export class GitDataError extends Error {
  readonly code: "invalid_object" | "invalid_pack" | "unsupported_path" | "pack_too_large" | "object_too_large"
  readonly details: Readonly<Record<string, string | number>>
  constructor(code: GitDataError["code"], message: string, details: Readonly<Record<string, string | number>> = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const lossyUtf8 = new TextDecoder("utf-8", { ignoreBOM: true })
const OID = /^[0-9a-f]{40}$/

export const isOid = (value: unknown): value is string => typeof value === "string" && OID.test(value)
export const isTreeMode = (mode: number): boolean => (mode & 0o170000) === MODE_TREE
export const isSubmoduleMode = (mode: number): boolean => (mode & 0o170000) === MODE_SUBMODULE

export function hashObject(kind: GitKind, bytes: Uint8Array): string {
  return gitObjectHash(kind as "blob", bytes)
}

export function hexOf(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")
}

/** Git sorts a directory as if its name ended in "/". */
export function treeKey(item: { readonly name: string; readonly mode: number }): string {
  return isTreeMode(item.mode) ? `${item.name}/` : item.name
}

/** Byte order of UTF-8, which differs from JavaScript's UTF-16 order above U+FFFF. */
export function compareBytes(a: string, b: string): number {
  if (a === b) return 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i)
    const y = b.charCodeAt(i)
    if (x !== y) {
      const xs = x >= 0xd800 && x <= 0xdfff
      const ys = y >= 0xd800 && y <= 0xdfff
      if (xs !== ys) return xs ? 1 : -1
      return x - y
    }
  }
  return a.length - b.length
}

export function parseTree(bytes: Uint8Array): ReadonlyArray<TreeItem> {
  const items: Array<TreeItem> = []
  const names = new Set<string>()
  let previous: string | undefined
  let at = 0
  while (at < bytes.byteLength) {
    let mode = 0
    const modeStart = at
    while (at < bytes.byteLength && bytes[at] !== 0x20) {
      const digit = bytes[at]! - 0x30
      if (digit < 0 || digit > 7 || at - modeStart > 6) throw new GitDataError("invalid_object", "tree entry has an invalid mode")
      mode = mode * 8 + digit
      at++
    }
    const nameStart = at + 1
    const nul = bytes.indexOf(0, nameStart)
    if (at === modeStart || nul < 0 || nul + 21 > bytes.byteLength) throw new GitDataError("invalid_object", "tree is truncated")
    const raw = bytes.subarray(nameStart, nul)
    let name: string
    try {
      name = strictUtf8.decode(raw)
    } catch {
      throw new GitDataError("unsupported_path", "A file name is not valid UTF-8.", { path: lossyUtf8.decode(raw) })
    }
    if (name === "" || name.includes("/")) throw new GitDataError("invalid_object", "tree entry has an invalid name")
    const type = mode & 0o170000
    if (raw.byteLength > MAX_NAME_BYTES) {
      throw new GitDataError("unsupported_path", `A file name can be at most ${MAX_NAME_BYTES} bytes.`, { path: `${name.slice(0, 100)}…`, limit: MAX_NAME_BYTES })
    }
    if (isRefusedName(name, type === MODE_SYMLINK)) {
      throw new GitDataError("unsupported_path", `"${name}" cannot be a file name in a commit.`, { path: name })
    }
    if (type !== MODE_TREE && type !== 0o100000 && type !== MODE_SYMLINK && type !== MODE_SUBMODULE) {
      throw new GitDataError("invalid_object", `tree entry "${name}" has unknown mode ${mode.toString(8)}`)
    }
    const key = treeKey({ name, mode })
    if ((previous !== undefined && compareBytes(previous, key) >= 0) || names.has(name)) {
      throw new GitDataError("invalid_object", `tree entries are unsorted or repeated at "${name}"`)
    }
    names.add(name)
    previous = key
    items.push({ name, mode, oid: hexOf(bytes.subarray(nul + 1, nul + 21)) })
    at = nul + 21
  }
  return items
}

export function encodeTree(items: ReadonlyArray<TreeItem>): Uint8Array {
  const sorted = [...items].sort((a, b) => compareBytes(treeKey(a), treeKey(b)))
  return Buffer.concat(sorted.flatMap((item) => [Buffer.from(`${item.mode.toString(8)} ${item.name}\0`), Buffer.from(item.oid, "hex")]))
}

function parsePerson(line: string): GitPerson {
  const match = /^(.*?) ?<([^>]*)>(?: (-?\d+))?(?: ([+-]\d+))?$/.exec(line)
  if (match === null) return { name: line, email: "", at: 0, timezone: "+0000" }
  return { name: match[1]!, email: match[2]!, at: Number(match[3] ?? 0) * 1000, timezone: match[4] ?? "+0000" }
}

/** A commit names its text encoding when it is not UTF-8. An unknown name reads as UTF-8. */
function commitText(bytes: Uint8Array): string {
  const text = lossyUtf8.decode(bytes)
  const label = /^encoding (\S+)$/m.exec(text.slice(0, Math.max(0, text.indexOf("\n\n"))))?.[1]
  if (label === undefined) return text
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return text
  }
}

export function parseCommit(bytes: Uint8Array): ParsedCommit {
  const text = commitText(bytes)
  const split = text.indexOf("\n\n")
  const head = split < 0 ? text : text.slice(0, split)
  const lines = head.split("\n")
  const tree = /^tree ([0-9a-f]{40})$/.exec(lines[0] ?? "")?.[1]
  if (tree === undefined) throw new GitDataError("invalid_object", "commit has no tree")
  const parents: Array<string> = []
  let at = 1
  for (; at < lines.length; at++) {
    const parent = /^parent ([0-9a-f]{40})$/.exec(lines[at]!)?.[1]
    if (parent === undefined) break
    parents.push(parent)
  }
  if (!lines[at]?.startsWith("author ")) throw new GitDataError("invalid_object", "commit has no author")
  const committer = lines[at + 1]
  if (!committer?.startsWith("committer ")) throw new GitDataError("invalid_object", "commit has no committer")
  return {
    tree,
    parents,
    author: parsePerson(lines[at]!.slice(7)),
    committer: parsePerson(committer.slice(10)),
    message: split < 0 ? "" : text.slice(split + 2)
  }
}

export function encodeCommit(input: {
  readonly tree: string
  readonly parents: ReadonlyArray<string>
  readonly name: string
  readonly email: string
  readonly atSec: number
  readonly message: string
}): Uint8Array {
  const who = `${input.name} <${input.email}> ${input.atSec} +0000`
  return Buffer.from(
    [`tree ${input.tree}`, ...input.parents.map((p) => `parent ${p}`), `author ${who}`, `committer ${who}`, "", input.message].join("\n")
  )
}

/** `git check-ref-format --branch`, plus a length bound. */
export function isBranchName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || Buffer.byteLength(name) > 255) return false
  if (name === "@" || name === "HEAD" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false
  if (name.includes("..") || name.includes("//") || name.includes("@{") || /[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false
  if (Buffer.from(name).toString("utf8") !== name) return false
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"))
}
