/** Records, keys and pure helpers of `HubFs`. Keys are ASCII so every store scans them in one order. */
import * as nodeCrypto from "node:crypto"
import type { GitKind, TreeItem } from "./gitObject.ts"
import { compareBytes, isSubmoduleMode, isTreeMode, MODE_SYMLINK } from "./gitObject.ts"

export const NS_REPO = "repo"
export const NS_ACL = "acl"
export const NS_MEMBER = "fs_member"
/** Directory rows: that a Git project has this name, and a copy of who owns an account. */
export const NS_PROJECT = "fs_project"
export const NS_OWNER = "fs_owner"
/** The owner of an account. The one that decides. */
export const NS_ACCOUNT = "fs_account"
export const NS_STATE = "fs_state"
export const NS_BRANCH = "fs_branch"
/** Secondary index `project:rev36:encodedName` for O(changed) `listBranches({ since })`. */
export const NS_BRANCH_REV = "fs_branch_rev"
export const NS_TRASH = "fs_trash"
export const NS_COMMIT = "fs_commit"
export const NS_OBJECT = "fs_object"
export const NS_PACK = "fs_pack"
export const NS_USAGE = "fs_usage"

export interface FsLimits {
  readonly packBytes: number
  readonly packObjects: number
  readonly objectBytes: number
  readonly treeBytes: number
  readonly commitBytes: number
  readonly packInflatedBytes: number
  readonly deltaPackInflatedBytes: number
  /** One file sent in parts. */
  readonly fileBytes: number
  readonly partBytes: number
  readonly fileParts: number
  /** Request bodies held in memory at once. Unpacking and batch reads share as much again. Others wait. */
  readonly bytesAtOnce: number
  readonly batchBlobs: number
  readonly batchBytes: number
  readonly missingOids: number
  readonly pageEntries: number
  readonly pageRows: number
  /** A page ends early rather than pass this, unless its first row alone does. */
  readonly pageBytes: number
  readonly pushCommits: number
  readonly pushObjects: number
  readonly trashDays: number
}

export const DEFAULT_FS_LIMITS: FsLimits = {
  packBytes: 32 * 1024 * 1024,
  packObjects: 20_000,
  objectBytes: 32 * 1024 * 1024,
  treeBytes: 32 * 1024 * 1024,
  commitBytes: 1024 * 1024,
  packInflatedBytes: 256 * 1024 * 1024,
  deltaPackInflatedBytes: 48 * 1024 * 1024,
  fileBytes: 100 * 1024 * 1024,
  partBytes: 8 * 1024 * 1024,
  fileParts: 64,
  bytesAtOnce: 512 * 1024 * 1024,
  batchBlobs: 512,
  batchBytes: 16 * 1024 * 1024,
  missingOids: 10_000,
  pageEntries: 10_000,
  pageRows: 1_000,
  pageBytes: 4 * 1024 * 1024,
  pushCommits: 5_000,
  pushObjects: 1_000_000,
  trashDays: 30
}

/**
 * Trees and commits up to this size are kept beside their row; larger ones are read from the pack.
 * Rows are read a thousand at a time, so this also bounds what one read can hold.
 */
export const INLINE_BYTES = 16 * 1024
/** What one upload may keep beside its rows. They are written together, so they are in memory together. */
export const INLINE_PACK_BYTES = 8 * 1024 * 1024
/** Trees and commits inflated together while walking a history. */
export const WALK_BYTES = 16 * 1024 * 1024
/** Folders one deep listing may read before it is sure to need them. */
export const PREFETCH_BYTES = 4 * 1024 * 1024
/** Bytes that one request may still spend. */
export class Allowance {
  #left: number
  constructor(bytes: number) {
    this.#left = bytes
  }
  take(bytes: number): boolean {
    if (bytes > this.#left) return false
    this.#left -= bytes
    return true
  }
}
/** Folders one comparison or merge may open. Only trees that repeat themselves to look endless reach it. */
export const WALK_FOLDERS = 100_000
/** Parent links one push may add, so commits that name thousands of parents cannot fill memory. */
export const PARENTS_PER_COMMIT = 4
export const DAY_MS = 86_400_000
export const UNSAVED_GRACE_MS = DAY_MS

/** Every branch, trash and commit write of a project checks and rewrites this row, so they serialize. */
export interface ProjectState {
  readonly revision: number
  readonly branches: number
  /** Raised when collection removes rows; a push that verified before it must verify again. */
  readonly epoch: number
  /** Oldest `since` that can still list every deletion. */
  readonly deletionsSince: number
  readonly requestId: string
  readonly owner: string
  /** True when `NS_BRANCH_REV` is maintained atomically for every branch write of this project. */
  readonly revIndex?: true
}

export interface BranchRow {
  readonly name: string
  readonly head: string
  readonly tree: string
  readonly baseBranch: string | null
  readonly baseCommit: string | null
  readonly owner: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly revision: number
  readonly requestId: string | null
  /** The trash entry this branch came back from, so a repeated restore finds it. */
  readonly restoredFrom?: string
}

export interface TrashRow {
  readonly id: string
  readonly reason: "deleted" | "replaced"
  readonly branch: BranchRow
  readonly revision: number
  readonly deletedAt: number
  readonly recoverableUntil: number
  /** Given up. Hidden, no longer keeps anything, and removed once its contents are gone. */
  readonly purging?: true
}

/** Present only when every object the commit reaches is stored in the project. */
export interface CommitRow {
  readonly tree: string
  readonly parents: ReadonlyArray<string>
  readonly generation: number
  readonly shallow: boolean
}

export interface FilePart {
  readonly pack: string
  readonly length: number
  readonly crc: number
}

export interface ObjectRow {
  readonly kind: GitKind
  readonly size: number
  readonly sha256?: string
  /** A large file: its zlib stream cut into pieces, each stored whole. `pack`, `offset` and `crc` are then unused. */
  readonly parts?: ReadonlyArray<FilePart>
  readonly pack: string
  readonly offset: number
  readonly length: number
  /** CRC-32 of the stored zlib stream. */
  readonly crc: number
  /** Project names of this account that hold the object. */
  readonly in: ReadonlyArray<string>
  readonly at: number
  readonly data?: string
}

export interface PackRow {
  /** `pending`: bytes may exist, no object row names them. `removing`: no object row will name it again. */
  readonly state: "pending" | "stored" | "removing"
  readonly bytes: number
  readonly live: number
  readonly at: number
  /** The project that uploaded this as a part of a large file, and the CRC-32 it arrived with. */
  readonly part?: { readonly project: string; readonly crc: number }
}

export const packsOf = (row: ObjectRow): ReadonlyArray<string> => row.parts?.map((part) => part.pack) ?? [row.pack]

/** `uniqueBytes` counts everything stored and is what to charge; `metadataBytes` is the part in trees, commits and tags. */
export interface UsageRow {
  readonly uniqueBytes: number
  readonly files: number
  readonly metadataBytes: number
  readonly metadataObjects: number
}

export const NO_USAGE: UsageRow = { uniqueBytes: 0, files: 0, metadataBytes: 0, metadataObjects: 0 }

export const memberKey = (actor: string, project: string): string => `${actor}|${project}`
export const branchKey = (project: string, name: string): string => `${project}:${encodeURIComponent(name)}`
export const branchRevKey = (project: string, revision: number, name: string): string =>
  `${project}:${revision.toString(36).padStart(9, "0")}:${encodeURIComponent(name)}`
/** Exclusive lower bound strictly past every `branchRevKey` at `since` and before `since + 1`. */
export const branchRevAfter = (project: string, since: number): string =>
  `${project}:${since.toString(36).padStart(9, "0")};`
export const objectKey = (account: string, oid: string): string => `${account}/${oid}`
export const commitKey = (project: string, oid: string): string => `${project}:${oid}`
export const trashPrefix = (project: string, name: string): string => `${project}:${shortHash(name)}-`
export const trashId = (name: string, revision: number): string => `${shortHash(name)}-${revision.toString(36).padStart(9, "0")}`

const shortHash = (value: string): string => nodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 16)
export const digestOf = (value: string): string => nodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32)

export function addUsage(usage: UsageRow, row: Pick<ObjectRow, "kind" | "size">, sign: 1 | -1): UsageRow {
  const uniqueBytes = usage.uniqueBytes + sign * row.size
  return row.kind === "blob"
    ? { ...usage, uniqueBytes, files: usage.files + sign }
    : { ...usage, uniqueBytes, metadataBytes: usage.metadataBytes + sign * row.size, metadataObjects: usage.metadataObjects + sign }
}

/** Rows for one reply: a number of them, and a number of bytes, whichever comes first. */
export class Page<A> {
  readonly rows: Array<A> = []
  /** There was another row. The reply must say so, or a client would take this page for the last. */
  more = false
  readonly most: number
  private readonly mostBytes: number
  private bytes = 0
  constructor(most: number, mostBytes: number) {
    this.most = most
    this.mostBytes = mostBytes
  }
  add(row: A, bytes: number): void {
    // The first row always fits, or the next request would ask for the same page forever.
    if (this.rows.length >= this.most || (this.rows.length > 0 && this.bytes + bytes > this.mostBytes)) {
      this.more = true
      return
    }
    this.bytes += bytes
    this.rows.push(row)
  }
}

/** What `path_len` in a listing can say. No path in a reply is longer. */
export const MAX_PATH_BYTES = 65_535
export const isPathTooLong = (path: string): boolean => path.length > MAX_PATH_BYTES || (path.length > MAX_PATH_BYTES / 4 && Buffer.byteLength(path) > MAX_PATH_BYTES)

/** An entry in `encodeListing`, without its path and with it. */
const ENTRY_BYTES = 67
export const entryBytes = (path: string): number => ENTRY_BYTES + Buffer.byteLength(path)
/** At most what a change or conflict takes in JSON: its path as written there, and up to three sides. */
export const jsonRowBytes = (path: string): number => Buffer.byteLength(JSON.stringify(path)) + 512

export type EntryKindName = "file" | "directory" | "symlink" | "submodule"
export function entryKind(mode: number): EntryKindName {
  if (isTreeMode(mode)) return "directory"
  if (isSubmoduleMode(mode)) return "submodule"
  return (mode & 0o170000) === MODE_SYMLINK ? "symlink" : "file"
}

export interface ListedEntry {
  readonly path: string
  readonly mode: number
  readonly oid: string
  readonly size: number
  readonly sha256: string | undefined
}

const KIND_BYTE: Readonly<Record<EntryKindName, number>> = { file: 1, directory: 2, symlink: 3, submodule: 4 }

/** `SFS1` version 2, laid out in `docs/fs-protocol.md` section 4. */
export function encodeListing(entries: ReadonlyArray<ListedEntry>, more: boolean): Uint8Array {
  const paths = entries.map((entry) => Buffer.from(entry.path))
  const out = Buffer.alloc(16 + paths.reduce((sum, path) => sum + ENTRY_BYTES + path.byteLength, 0))
  out.write("SFS1", 0, "latin1")
  out.writeUInt32LE(2, 4)
  out.writeUInt32LE(entries.length, 8)
  out.writeUInt32LE(more ? 1 : 0, 12)
  let at = 16
  entries.forEach((entry, i) => {
    const path = paths[i]!
    out.writeUInt8(KIND_BYTE[entryKind(entry.mode)], at)
    out.writeUInt32LE(entry.mode, at + 1)
    out.writeBigUInt64LE(BigInt(entry.size), at + 5)
    out.write(entry.oid, at + 13, "hex")
    if (entry.sha256 !== undefined) out.write(entry.sha256, at + 33, "hex")
    out.writeUInt16LE(path.byteLength, at + 65)
    path.copy(out, at + ENTRY_BYTES)
    at += ENTRY_BYTES + path.byteLength
  })
  return out
}

export interface NamePair {
  readonly key: string
  readonly name: string
  readonly from: TreeItem | undefined
  readonly to: TreeItem | undefined
}

/** Two trees side by side in Git order. A file and a directory of one name stay separate. */
export function pairTrees(from: ReadonlyArray<TreeItem>, to: ReadonlyArray<TreeItem>): ReadonlyArray<NamePair> {
  const keyOf = (item: TreeItem) => (isTreeMode(item.mode) ? `${item.name}/` : item.name)
  const pairs: Array<NamePair> = []
  let i = 0
  let j = 0
  while (i < from.length || j < to.length) {
    const a = from[i]
    const b = to[j]
    const order = a === undefined ? 1 : b === undefined ? -1 : compareBytes(keyOf(a), keyOf(b))
    const item = order <= 0 ? a! : b!
    pairs.push({ key: keyOf(item), name: item.name, from: order <= 0 ? a : undefined, to: order >= 0 ? b : undefined })
    if (order <= 0) i++
    if (order >= 0) j++
  }
  return pairs
}

/**
 * An entry the old tree already proves stored. A submodule names a commit that is never stored,
 * so it proves nothing about a file with the same ID.
 */
export const isCarried = (pair: NamePair): boolean =>
  pair.from !== undefined && pair.from.oid === pair.to?.oid && !isSubmoduleMode(pair.from.mode)

/** Split a list so that no group weighs more than `most`, unless one item alone does. */
export function groupBySize<A>(items: ReadonlyArray<A>, sizeOf: (item: A) => number, most: number): ReadonlyArray<ReadonlyArray<A>> {
  const groups: Array<Array<A>> = []
  let weight = Infinity
  for (const item of items) {
    const size = sizeOf(item)
    if (weight + size > most) {
      groups.push([])
      weight = 0
    }
    groups[groups.length - 1]!.push(item)
    weight += size
  }
  return groups
}

export type ConflictReason = "both_modified" | "both_added" | "deleted_by_us" | "deleted_by_them" | "type_changed"

const same = (a: TreeItem | undefined, b: TreeItem | undefined): boolean => a?.oid === b?.oid && a?.mode === b?.mode
const isDir = (item: TreeItem | undefined): boolean => item !== undefined && isTreeMode(item.mode)

export type MergeStep = { readonly item: TreeItem | undefined } | { readonly conflict: ConflictReason }

/** Decide one side-independent entry of a three-way merge; directories conflict only through their contents. */
export function mergeStep(base: TreeItem | undefined, ours: TreeItem | undefined, theirs: TreeItem | undefined): MergeStep {
  if (same(ours, theirs) || same(base, theirs)) return { item: ours }
  if (same(base, ours)) return { item: theirs }
  if (ours === undefined) return { conflict: "deleted_by_us" }
  if (theirs === undefined) return { conflict: "deleted_by_them" }
  if (entryKind(ours.mode) !== entryKind(theirs.mode)) return { conflict: "type_changed" }
  return { conflict: base === undefined ? "both_added" : "both_modified" }
}

/** A file and a folder of one name are separate entries, as in Git's own merge. */
export const fileOf = (item: TreeItem | undefined): TreeItem | undefined => (isDir(item) ? undefined : item)
export const folderOf = (item: TreeItem | undefined): TreeItem | undefined => (isDir(item) ? item : undefined)

export interface ByteRange {
  readonly pack: string
  readonly offset: number
  readonly length: number
}

/** Join nearby ranges of one pack so a batch costs few object-store reads. Input must be sorted by pack, offset. */
export function coalesce<A extends ByteRange>(ranges: ReadonlyArray<A>, gap = 65_536, most = 8 * 1024 * 1024): ReadonlyArray<ByteRange & { readonly items: ReadonlyArray<A> }> {
  const out: Array<{ pack: string; offset: number; length: number; items: Array<A> }> = []
  for (const range of ranges) {
    const last = out[out.length - 1]
    const end = range.offset + range.length
    if (last !== undefined && last.pack === range.pack && range.offset - (last.offset + last.length) <= gap && end - last.offset <= most) {
      last.length = Math.max(last.length, end - last.offset)
      last.items.push(range)
    } else {
      out.push({ pack: range.pack, offset: range.offset, length: range.length, items: [range] })
    }
  }
  return out
}

export const byPosition = (a: ByteRange, b: ByteRange): number =>
  a.pack < b.pack ? -1 : a.pack > b.pack ? 1 : a.offset - b.offset

/** Highest generation first. */
export class CommitQueue {
  private readonly items: Array<{ readonly oid: string; readonly generation: number }> = []
  get size(): number {
    return this.items.length
  }
  push(oid: string, generation: number): void {
    let lo = 0
    let hi = this.items.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.items[mid]!.generation < generation) lo = mid + 1
      else hi = mid
    }
    this.items.splice(lo, 0, { oid, generation })
  }
  every(test: (oid: string) => boolean): boolean {
    return this.items.every((item) => test(item.oid))
  }
  pop(): string | undefined {
    return this.items.pop()?.oid
  }
}
