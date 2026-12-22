/** One file whose zlib stream is stored in parts: inflated and hashed a small chunk at a time. */
import * as nodeCrypto from "node:crypto"
import { Readable } from "node:stream"
import * as nodeZlib from "node:zlib"
import { GitDataError } from "./gitObject.ts"

const CHUNK = 256 * 1024

const invalid = (message: string): GitDataError => new GitDataError("invalid_object", message)

/** The contents of a zlib stream of `length` bytes, which must inflate to exactly `size`. */
export async function* inflateFile(source: AsyncIterable<Uint8Array>, length: number, size: number): AsyncGenerator<Uint8Array> {
  const inflate = nodeZlib.createInflate({ chunkSize: CHUNK })
  const input = Readable.from(source, { objectMode: true, highWaterMark: 1 })
  let failure: unknown
  input.on("error", (cause) => {
    failure = cause
    inflate.destroy(cause)
  })
  input.pipe(inflate)
  let written = 0
  try {
    for await (const chunk of inflate) {
      written += (chunk as Uint8Array).byteLength
      if (written > size) throw invalid(`The file is larger than the ${size} bytes declared.`)
      yield chunk as Uint8Array
    }
  } catch (cause) {
    if (failure !== undefined) throw failure
    if (cause instanceof GitDataError) throw cause
    throw invalid("The parts are not one zlib stream.")
  } finally {
    input.destroy()
    inflate.destroy()
  }
  if (written !== size) throw invalid(`The file has ${written} bytes, not the ${size} declared.`)
  if (inflate.bytesWritten !== length) throw invalid("The parts have bytes after the end of the file.")
}

export interface FileHashes {
  readonly oid: string
  readonly sha256: string
}

/** Pass chunks through while hashing them as Git and as SHA-256. */
export class FileHasher {
  private readonly git: nodeCrypto.Hash
  private readonly plain = nodeCrypto.createHash("sha256")
  constructor(size: number) {
    this.git = nodeCrypto.createHash("sha1").update(`blob ${size}\0`)
  }
  add(chunk: Uint8Array): void {
    this.git.update(chunk)
    this.plain.update(chunk)
  }
  done(): FileHashes {
    return { oid: this.git.digest("hex"), sha256: this.plain.digest("hex") }
  }
}

export async function hashFile(source: AsyncIterable<Uint8Array>, length: number, size: number): Promise<FileHashes> {
  const hasher = new FileHasher(size)
  for await (const chunk of inflateFile(source, length, size)) hasher.add(chunk)
  return hasher.done()
}

/** Bytes `start` to `end` (exclusive) of a file, checked against its ID when all of it is read. */
export async function* readFileRange(source: AsyncIterable<Uint8Array>, length: number, size: number, oid: string, start: number, end: number): AsyncGenerator<Uint8Array> {
  const hasher = new FileHasher(size)
  let at = 0
  for await (const chunk of inflateFile(source, length, size)) {
    hasher.add(chunk)
    const from = Math.max(0, start - at)
    const to = Math.min(chunk.byteLength, end - at)
    if (from < to) yield chunk.subarray(from, to)
    at += chunk.byteLength
    if (at >= end && end < size) return
  }
  if (hasher.done().oid !== oid) throw invalid("The stored file does not match its ID.")
}
