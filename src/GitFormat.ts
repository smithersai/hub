/**
 * Pure Git object hashing & framing helpers (SHA-1 blob, tree, commit) plus SHA-256 digest.
 * Uses Node's WebCrypto / crypto module so commits stored in Piper carry lossless Git OIDs
 * and can interoperate directly with real `git` and `jj` without duplicating packfiles.
 */
import * as nodeCrypto from "node:crypto"
import type { TreeEntry } from "./Manifest.ts"

const encoder = new TextEncoder()

export function sha256Hex(bytes: Uint8Array): string {
  return nodeCrypto.createHash("sha256").update(bytes).digest("hex")
}

export function sha1Bytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(nodeCrypto.createHash("sha1").update(bytes).digest())
}

export function sha1Hex(bytes: Uint8Array): string {
  return nodeCrypto.createHash("sha1").update(bytes).digest("hex")
}

export function gitObjectBuffer(kind: "blob" | "tree" | "commit", payload: Uint8Array): Uint8Array {
  const header = encoder.encode(`${kind} ${payload.byteLength}\0`)
  const full = new Uint8Array(header.byteLength + payload.byteLength)
  full.set(header, 0)
  full.set(payload, header.byteLength)
  return full
}

export function gitBlobOid(bytes: Uint8Array): string {
  return sha1Hex(gitObjectBuffer("blob", bytes))
}

interface DirNode {
  readonly files: Map<string, { mode: string; oidHex: string }>
  readonly dirs: Map<string, DirNode>
}

function makeDirNode(): DirNode {
  return { files: new Map(), dirs: new Map() }
}

function hexToRaw20(hex: string): Uint8Array {
  const out = new Uint8Array(20)
  for (let i = 0; i < 20; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function gitTreeSortKey(name: string, isDir: boolean): string {
  return isDir ? `${name}/` : name
}

function hashDirNode(node: DirNode): { oidHex: string; rawObjects: Array<{ oid: string; body: Uint8Array }> } {
  const rawObjects: Array<{ oid: string; body: Uint8Array }> = []
  const items: Array<{ name: string; isDir: boolean; mode: string; oidHex: string }> = []

  for (const [name, f] of node.files) {
    items.push({ name, isDir: false, mode: f.mode, oidHex: f.oidHex })
  }
  for (const [name, child] of node.dirs) {
    const hashed = hashDirNode(child)
    rawObjects.push(...hashed.rawObjects)
    items.push({ name, isDir: true, mode: "40000", oidHex: hashed.oidHex })
  }

  items.sort((a, b) => {
    const ka = gitTreeSortKey(a.name, a.isDir)
    const kb = gitTreeSortKey(b.name, b.isDir)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })

  const chunks: Uint8Array[] = []
  let total = 0
  for (const item of items) {
    const prefix = encoder.encode(`${item.mode} ${item.name}\0`)
    const rawOid = hexToRaw20(item.oidHex)
    chunks.push(prefix, rawOid)
    total += prefix.byteLength + rawOid.byteLength
  }
  const payload = new Uint8Array(total)
  let off = 0
  for (const chunk of chunks) {
    payload.set(chunk, off)
    off += chunk.byteLength
  }
  const full = gitObjectBuffer("tree", payload)
  const oidHex = sha1Hex(full)
  rawObjects.push({ oid: oidHex, body: full })
  return { oidHex, rawObjects }
}

/**
 * Compute deterministic Git tree OID for a canonical set of manifest entries.
 * Uses a SHA-1 derived from each file's blob Git OID (or symlink target bytes).
 */
export function buildGitTreeFromManifest(
  entries: ReadonlyArray<TreeEntry>,
  resolveBlobGitOid: (entry: TreeEntry) => string
): { treeOid: string; treeObjects: Array<{ oid: string; body: Uint8Array }> } {
  const root = makeDirNode()
  for (const entry of entries) {
    if (entry.kind === "dir") continue
    const parts = entry.path.split("/")
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      let next = cur.dirs.get(seg)
      if (!next) {
        next = makeDirNode()
        cur.dirs.set(seg, next)
      }
      cur = next
    }
    const fileName = parts[parts.length - 1]!
    const mode = entry.kind === "symlink" ? "120000" : (entry.mode & 0o111) !== 0 ? "100755" : "100644"
    cur.files.set(fileName, { mode, oidHex: resolveBlobGitOid(entry) })
  }
  const hashed = hashDirNode(root)
  return { treeOid: hashed.oidHex, treeObjects: hashed.rawObjects }
}

export function buildGitCommitObject(params: {
  readonly treeOid: string
  readonly parentOids: ReadonlyArray<string>
  readonly author: string
  readonly email: string
  readonly timestampSec: number
  readonly message: string
}): { commitOid: string; body: Uint8Array } {
  const lines: string[] = [`tree ${params.treeOid}`]
  for (const parent of params.parentOids) {
    lines.push(`parent ${parent}`)
  }
  lines.push(`author ${params.author} <${params.email}> ${params.timestampSec} +0000`)
  lines.push(`committer ${params.author} <${params.email}> ${params.timestampSec} +0000`)
  lines.push("")
  lines.push(params.message.endsWith("\n") ? params.message : `${params.message}\n`)
  const payload = encoder.encode(lines.join("\n"))
  const body = gitObjectBuffer("commit", payload)
  return { commitOid: sha1Hex(body), body }
}
