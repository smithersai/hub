import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { sha256Hex } from "../GitFormat.ts"

export const DEFAULT_MAX_BLOB_BYTES = 64 * 1024 * 1024 // 64 MiB

export function validateSha256(hash: string): string {
  const lower = hash.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(lower)) {
    throw new Error(`invalid sha256 digest: "${hash}"`)
  }
  return lower
}

export function diskBlobPath(rootDir: string, hash: string): string {
  const clean = validateSha256(hash)
  return nodePath.join(rootDir, clean.slice(0, 2), clean.slice(2, 4), clean)
}

export function diskPutBlob(
  rootDir: string,
  bytes: Uint8Array,
  expectedHash?: string,
  maxBytes = DEFAULT_MAX_BLOB_BYTES
): string {
  if (bytes.byteLength > maxBytes) {
    throw new Error(`blob size ${bytes.byteLength} exceeds max ${maxBytes}`)
  }
  const digest = sha256Hex(bytes)
  if (expectedHash !== undefined && validateSha256(expectedHash) !== digest) {
    throw new Error(`sha256 mismatch: expected ${expectedHash}, computed ${digest}`)
  }
  const dest = diskBlobPath(rootDir, digest)
  if (nodeFs.existsSync(dest)) {
    return digest
  }
  nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`
  nodeFs.writeFileSync(tmp, bytes)
  nodeFs.renameSync(tmp, dest)
  return digest
}

export function diskGetBlob(rootDir: string, hash: string): Uint8Array | undefined {
  const dest = diskBlobPath(rootDir, hash)
  if (!nodeFs.existsSync(dest)) {
    return undefined
  }
  const buf = nodeFs.readFileSync(dest)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export function diskHasBlob(rootDir: string, hash: string): boolean {
  return nodeFs.existsSync(diskBlobPath(rootDir, hash))
}
