import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { sha256Hex } from "../GitFormat.ts"
import type { TreeEntry } from "../Manifest.ts"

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

/**
 * Safely reads one walked entry without following symlinks (`O_NOFOLLOW`), verifying
 * the parent directory stays strictly inside `rootRealPath` and the opened descriptor
 * is a regular file (prevents TOCTOU symlink-swap exfiltration during ingestion).
 */
export function readFileEntryOne(item: WalkedPath): { readonly entry: TreeEntry; readonly bytes?: Uint8Array | undefined } {
  if (item.kind === "dir") {
    return {
      entry: { path: item.relPath, kind: "dir", mode: item.mode, size: 0, sha256: "0".repeat(64) }
    }
  }
  if (item.kind === "symlink") {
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

  const parentReal = nodeFs.realpathSync(nodePath.dirname(item.absPath))
  if (parentReal !== item.rootRealPath && !parentReal.startsWith(`${item.rootRealPath}${nodePath.sep}`)) {
    throw new Error(`refusing to ingest path outside root directory: ${item.relPath}`)
  }
  const safePath = nodePath.join(parentReal, nodePath.basename(item.absPath))
  const flags = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0)
  const fd = nodeFs.openSync(safePath, flags)
  try {
    const st = nodeFs.fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`refusing to ingest non-regular file: ${item.relPath}`)
    }
    const buf = nodeFs.readFileSync(fd)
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
