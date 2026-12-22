import * as nodeCrypto from "node:crypto"
import * as nodeFs from "node:fs"
import * as nodePath from "node:path"

export const DEFAULT_MAX_BLOB_BYTES = 128 * 1024 * 1024

export function validateSha256(sha256: string): string {
  const lower = sha256.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(lower)) {
    throw new Error(`Invalid SHA-256 hex digest: ${sha256}`)
  }
  return lower
}

export function blobPath(rootDir: string, sha256: string): string {
  const clean = validateSha256(sha256)
  return nodePath.join(rootDir, clean.slice(0, 2), clean.slice(2, 4), clean)
}

export const diskBlobPath = blobPath

function fsyncDirChain(leafDir: string, stopDir: string): void {
  const resolvedStop = nodePath.resolve(stopDir)
  let cur = nodePath.resolve(leafDir)
  while (true) {
    const dirFd = nodeFs.openSync(cur, "r")
    try {
      nodeFs.fsyncSync(dirFd)
    } finally {
      nodeFs.closeSync(dirFd)
    }
    if (cur === resolvedStop) break
    const parent = nodePath.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
}

export function diskPutBlob(
  rootDir: string,
  bytes: Uint8Array,
  expectedSha256?: string,
  maxBytes = DEFAULT_MAX_BLOB_BYTES
): string {
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Blob exceeds max size (${bytes.byteLength} > ${maxBytes})`)
  }
  const digest = nodeCrypto.createHash("sha256").update(bytes).digest("hex")
  if (expectedSha256 !== undefined && validateSha256(expectedSha256) !== digest) {
    throw new Error(`SHA-256 mismatch on put: expected ${expectedSha256}, got ${digest}`)
  }
  const dest = blobPath(rootDir, digest)
  // Verify existing object integrity before deduplicating; repair transparently if corrupted!
  if (nodeFs.existsSync(dest)) {
    try {
      const existing = nodeFs.readFileSync(dest)
      const existingDigest = nodeCrypto.createHash("sha256").update(existing).digest("hex")
      if (existingDigest === digest) return digest
    } catch {
      // Fall through and atomically rewrite/repair
    }
  }
  writeDurably(rootDir, dest, bytes)
  return digest
}

/** Write, fsync and rename, so a crash leaves the whole file or none. */
function writeDurably(rootDir: string, dest: string, bytes: Uint8Array): void {
  const created = nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true, mode: 0o700 })
  // A new folder survives a power loss only once the folder that names it is flushed too.
  const parent = nodePath.dirname(nodePath.resolve(rootDir))
  const above = created === undefined ? parent : nodePath.dirname(nodePath.resolve(created))
  const stop = above.length < parent.length ? above : parent
  const tmp = `${dest}.${process.pid}.${nodeCrypto.randomBytes(6).toString("hex")}.tmp`
  try {
    const fd = nodeFs.openSync(tmp, "wx", 0o600)
    try {
      let off = 0
      while (off < bytes.byteLength) {
        off += nodeFs.writeSync(fd, bytes, off, bytes.byteLength - off)
      }
      nodeFs.fsyncSync(fd)
    } finally {
      nodeFs.closeSync(fd)
    }
    nodeFs.renameSync(tmp, dest)
    fsyncDirChain(nodePath.dirname(dest), stop)
  } catch (err) {
    try {
      nodeFs.rmSync(tmp, { force: true })
    } catch {
      // Best-effort cleanup of temp file
    }
    throw err
  }
}

/** Store bytes under a caller-chosen 64-hex name, in a folder of `rootDir`. */
export function diskWriteNamed(rootDir: string, folder: string, name: string, bytes: Uint8Array): void {
  writeDurably(rootDir, blobPath(nodePath.join(rootDir, folder), name), bytes)
}

export function diskGetBlob(rootDir: string, sha256: string, maxBytes = DEFAULT_MAX_BLOB_BYTES): Uint8Array | undefined {
  const dest = blobPath(rootDir, sha256)
  const flags = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0)
  let fd: number
  try {
    fd = nodeFs.openSync(dest, flags)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined
    throw err
  }
  try {
    const st = nodeFs.fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`Blob path is not a regular file: ${dest}`)
    }
    if (st.size > maxBytes) {
      throw new Error(`Blob ${sha256} size ${st.size} exceeds limit ${maxBytes}`)
    }
    const buf = nodeFs.readFileSync(fd)
    if (buf.byteLength > maxBytes) {
      throw new Error(`Blob ${sha256} length ${buf.byteLength} exceeds limit ${maxBytes}`)
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  } finally {
    nodeFs.closeSync(fd)
  }
}

export function diskHasBlob(rootDir: string, sha256: string): boolean {
  const dest = blobPath(rootDir, sha256)
  if (!nodeFs.existsSync(dest)) return false
  try {
    const bytes = nodeFs.readFileSync(dest)
    const actual = nodeCrypto.createHash("sha256").update(bytes).digest("hex")
    return actual === validateSha256(sha256)
  } catch {
    return false
  }
}

export function diskReadRange(rootDir: string, sha256: string, offset: number, length: number): Uint8Array {
  const fd = nodeFs.openSync(blobPath(rootDir, sha256), nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0))
  try {
    const out = new Uint8Array(length)
    let at = 0
    while (at < length) {
      const n = nodeFs.readSync(fd, out, at, length - at, offset + at)
      if (n === 0) throw new Error(`${sha256} is shorter than ${offset + length} bytes`)
      at += n
    }
    return out
  } finally {
    nodeFs.closeSync(fd)
  }
}

export function diskRemoveBlob(rootDir: string, sha256: string): void {
  nodeFs.rmSync(blobPath(rootDir, sha256), { force: true })
}
