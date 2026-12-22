/** One file whose zlib stream is stored in parts: inflated and hashed a small chunk at a time. */
import * as nodeCrypto from "node:crypto"
import * as nodeZlib from "node:zlib"
import { GitDataError } from "./gitObject.ts"

const CHUNK = 256 * 1024
const INPUT_SLICE = 256 * 1024

const invalid = (message: string): GitDataError => new GitDataError("invalid_object", message)

/**
 * The contents of a zlib stream of `length` bytes, which must inflate to exactly `size`.
 * Feeds small slices with explicit pause/resume backpressure so a multi-MiB part never inflates
 * into an unbounded burst of buffered output chunks and the next part is not fetched ahead.
 */
export async function* inflateFile(source: AsyncIterable<Uint8Array>, length: number, size: number): AsyncGenerator<Uint8Array> {
  const inflate = nodeZlib.createInflate({ chunkSize: CHUNK })
  const queue: Array<Uint8Array> = []
  let inflateError: unknown
  let sourceError: unknown
  let ended = false
  let wake: (() => void) | undefined
  const notify = (): void => {
    const fn = wake
    wake = undefined
    fn?.()
  }
  inflate.on("data", (chunk: Uint8Array) => {
    queue.push(chunk)
    inflate.pause()
    notify()
  })
  inflate.on("error", (cause) => {
    if (inflateError === undefined) inflateError = cause
    notify()
  })
  inflate.on("end", () => {
    ended = true
    notify()
  })

  const iter = source[Symbol.asyncIterator]()
  let written = 0
  let iterDone = false
  try {
    for (;;) {
      let step: IteratorResult<Uint8Array>
      try {
        step = await iter.next()
      } catch (cause) {
        sourceError = cause
        throw cause
      }
      if (step.done) {
        iterDone = true
        break
      }
      const part = step.value
      for (let at = 0; at < part.byteLength; at += INPUT_SLICE) {
        const end = at + INPUT_SLICE < part.byteLength ? at + INPUT_SLICE : part.byteLength
        const slice = at === 0 && end === part.byteLength ? part : part.subarray(at, end)
        let writing = true
        inflate.write(slice, (err) => {
          writing = false
          if (err && inflateError === undefined) inflateError = err
          notify()
        })
        while (writing || queue.length > 0) {
          if (queue.length > 0) {
            const chunk = queue.shift()!
            written += chunk.byteLength
            if (written > size) throw invalid(`The file is larger than the ${size} bytes declared.`)
            yield chunk
            if (queue.length === 0 && inflate.isPaused()) inflate.resume()
            continue
          }
          if (inflateError !== undefined) throw inflateError
          if (writing) await new Promise<void>((resolve) => { wake = resolve })
        }
        if (inflateError !== undefined) throw inflateError
      }
    }
    inflate.end()
    while (!ended || queue.length > 0) {
      if (queue.length > 0) {
        const chunk = queue.shift()!
        written += chunk.byteLength
        if (written > size) throw invalid(`The file is larger than the ${size} bytes declared.`)
        yield chunk
        if (queue.length === 0 && inflate.isPaused()) inflate.resume()
        continue
      }
      if (inflateError !== undefined) throw inflateError
      if (!ended) await new Promise<void>((resolve) => { wake = resolve })
    }
  } catch (cause) {
    if (sourceError !== undefined) throw sourceError
    if (cause instanceof GitDataError) throw cause
    throw invalid("The parts are not one zlib stream.")
  } finally {
    inflate.destroy()
    if (!iterDone) {
      try {
        await iter.return?.()
      } catch {
        // Ignore cleanup errors on early consumer stop.
      }
    }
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
