import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { sha256Hex } from "../GitFormat.ts"
import type { TreeEntry } from "../Manifest.ts"

export interface WalkedFile {
  readonly entry: TreeEntry
  readonly bytes?: Uint8Array | undefined
}

export function walkLocalDirectory(rootDir: string, skipNames: ReadonlySet<string> = new Set()): ReadonlyArray<WalkedFile> {
  const results: WalkedFile[] = []

  function visit(absDir: string, relPrefix: string): void {
    const dirents = nodeFs.readdirSync(absDir, { withFileTypes: true })
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const dirent of dirents) {
      if (skipNames.has(dirent.name)) continue
      const absPath = nodePath.join(absDir, dirent.name)
      const relPath = relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`
      const st = nodeFs.lstatSync(absPath)
      if (st.isSymbolicLink()) {
        const target = nodeFs.readlinkSync(absPath)
        results.push({
          entry: {
            path: relPath,
            kind: "symlink",
            mode: 0o120777,
            size: Buffer.byteLength(target),
            sha256: "0".repeat(64),
            target
          }
        })
      } else if (st.isDirectory()) {
        results.push({
          entry: {
            path: relPath,
            kind: "dir",
            mode: 0o040755,
            size: 0,
            sha256: "0".repeat(64)
          }
        })
        visit(absPath, relPath)
      } else if (st.isFile()) {
        const buf = nodeFs.readFileSync(absPath)
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        const sha256 = sha256Hex(bytes)
        const isExec = (st.mode & 0o111) !== 0
        results.push({
          entry: {
            path: relPath,
            kind: "file",
            mode: isExec ? 0o100755 : 0o100644,
            size: bytes.byteLength,
            sha256
          },
          bytes
        })
      }
    }
  }

  visit(rootDir, "")
  return results
}
