import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { sha256Hex } from "../GitFormat.ts"
import type { TreeEntry } from "../Manifest.ts"
import { DEFAULT_MAX_BLOB_BYTES } from "./disk.ts"

export interface WalkedPath {
  readonly kind: "file" | "dir" | "symlink"
  readonly relPath: string
  readonly absPath: string
  readonly rootRealPath: string
  readonly mode: number
  readonly target?: string | undefined
}

export function walkLocalPaths(rootDir: string, skipNames: ReadonlySet<string> = new Set()): ReadonlyArray<WalkedPath> {
  const results: WalkedPath[] = []
  const rootRealPath = nodeFs.realpathSync(rootDir)

  function visit(absDir: string, relPrefix: string): void {
    const dirReal = nodeFs.realpathSync(absDir)
    if (dirReal !== rootRealPath && !dirReal.startsWith(`${rootRealPath}${nodePath.sep}`)) {
      throw new Error(`refusing to walk directory outside root: ${relPrefix}`)
    }
    const dirents = nodeFs.readdirSync(absDir, { withFileTypes: true })
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const dirent of dirents) {
      if (skipNames.has(dirent.name)) continue
      const absPath = nodePath.join(absDir, dirent.name)
      const relPath = relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`
      const st = nodeFs.lstatSync(absPath)
      if (st.isSymbolicLink()) {
        results.push({
          kind: "symlink",
          relPath,
          absPath,
          rootRealPath,
          mode: 0o120777,
          target: nodeFs.readlinkSync(absPath)
        })
      } else if (st.isDirectory()) {
        results.push({
          kind: "dir",
          relPath,
          absPath,
          rootRealPath,
          mode: 0o040755
        })
        visit(absPath, relPath)
      } else if (st.isFile()) {
        const isExec = (st.mode & 0o111) !== 0
        results.push({
          kind: "file",
          relPath,
          absPath,
          rootRealPath,
          mode: isExec ? 0o100755 : 0o100644
        })
      }
    }
  }

  visit(rootRealPath, "")
  return results
}

function assertNoSymlinkAncestors(rootRealPath: string, relPath: string): string {
  const parts = relPath.split("/").filter((p) => p.length > 0)
  if (parts.length === 0) {
    throw new Error(`invalid empty relative path`)
  }
  let cur = rootRealPath
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!
    if (seg === "." || seg === "..") {
      throw new Error(`refusing path traversal segment in ${relPath}`)
    }
    cur = nodePath.join(cur, seg)
    const st = nodeFs.lstatSync(cur)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing symlink or non-directory ancestor during ingestion: ${relPath}`)
    }
  }
  const leaf = parts[parts.length - 1]!
  if (leaf === "." || leaf === "..") {
    throw new Error(`refusing path traversal leaf in ${relPath}`)
  }
  return nodePath.join(cur, leaf)
}

/**
 * Safely reads one walked entry without following symlinks (`O_NOFOLLOW`), verifying:
 * 1. Every ancestor directory from `rootRealPath` is a real non-symlink directory (checked pre & post open).
 * 2. The opened descriptor is a regular file matching the post-open `lstat` `(dev, ino)` identity.
 * 3. On Linux, `/proc/self/fd/<fd>` resolves strictly inside `rootRealPath` (kernel-pinned fd path check).
 */
export function readFileEntryOne(
  item: WalkedPath,
  maxBytes = DEFAULT_MAX_BLOB_BYTES
): { readonly entry: TreeEntry; readonly bytes?: Uint8Array | undefined } {
  const safePath = assertNoSymlinkAncestors(item.rootRealPath, item.relPath)
  const parentReal = nodeFs.realpathSync(nodePath.dirname(safePath))
  if (parentReal !== item.rootRealPath && !parentReal.startsWith(`${item.rootRealPath}${nodePath.sep}`)) {
    throw new Error(`refusing to ingest path outside root directory: ${item.relPath}`)
  }
  if (item.kind === "dir") {
    const st = nodeFs.lstatSync(safePath)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing concurrently mutated directory during ingestion: ${item.relPath}`)
    }
    return {
      entry: { path: item.relPath, kind: "dir", mode: item.mode, size: 0, sha256: "0".repeat(64) }
    }
  }
  if (item.kind === "symlink") {
    const st = nodeFs.lstatSync(safePath)
    if (!st.isSymbolicLink()) {
      throw new Error(`refusing concurrently mutated symlink during ingestion: ${item.relPath}`)
    }
    const target = item.target ?? ""
    return {
      entry: {
        path: item.relPath,
        kind: "symlink",
        mode: item.mode,
        size: Buffer.byteLength(target),
        sha256: "0".repeat(64),
        target
      }
    }
  }

  // O_NONBLOCK prevents blocking indefinitely if a FIFO/named pipe is swapped in at `safePath`!
  const flags =
    nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0) | (nodeFs.constants.O_NONBLOCK ?? 0)
  const fd = nodeFs.openSync(safePath, flags)
  try {
    const st = nodeFs.fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`refusing to ingest non-regular file: ${item.relPath}`)
    }
    if (st.size > maxBytes) {
      throw new Error(`refusing oversized file during ingestion (${st.size} > ${maxBytes}): ${item.relPath}`)
    }
    // On Linux, verify the kernel-pinned open fd path itself stays inside rootRealPath!
    if (process.platform === "linux") {
      const fdPath = nodeFs.readlinkSync(`/proc/self/fd/${fd}`)
      if (!fdPath.startsWith(`${item.rootRealPath}${nodePath.sep}`)) {
        throw new Error(`refusing fd resolved outside root directory: ${item.relPath}`)
      }
    }
    // Post-open ancestor + (dev, ino) verification catches any concurrent ancestor symlink swap!
    const postPath = assertNoSymlinkAncestors(item.rootRealPath, item.relPath)
    const postSt = nodeFs.lstatSync(postPath)
    if (postSt.isSymbolicLink() || !postSt.isFile() || postSt.dev !== st.dev || postSt.ino !== st.ino) {
      throw new Error(`refusing concurrently mutated file during ingestion: ${item.relPath}`)
    }
    const buf = nodeFs.readFileSync(fd)
    if (buf.byteLength > maxBytes) {
      throw new Error(`refusing oversized file bytes during ingestion (${buf.byteLength} > ${maxBytes}): ${item.relPath}`)
    }
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    return {
      entry: {
        path: item.relPath,
        kind: "file",
        mode: item.mode,
        size: bytes.byteLength,
        sha256: sha256Hex(bytes)
      },
      bytes
    }
  } finally {
    nodeFs.closeSync(fd)
  }
}
