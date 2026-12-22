/**
 * Pure Git packfile (version 2) reader and writer.
 *
 * The Hub stores only packs whose entries are whole zlib streams, so a stored
 * object is one byte range and an export copies that range without inflating it.
 * Deltas are accepted on upload and resolved here.
 */
import * as nodeCrypto from "node:crypto"
import * as nodeZlib from "node:zlib"
import { sha256Hex } from "../GitFormat.ts"
import { GitDataError, type GitKind, hashObject, hexOf } from "./gitObject.ts"

export interface PackLimits {
  readonly packObjects: number
  readonly objectBytes: number
  readonly treeBytes: number
  readonly commitBytes: number
  /** What a pack may inflate to in all. Bounds the time one upload takes. */
  readonly packInflatedBytes: number
  /** What may be inflated in memory at once: every tree and commit, and everything in a pack with deltas. */
  readonly deltaPackInflatedBytes: number
}

/** One verified whole object and where its zlib stream sits in the pack. */
export interface PackedObject {
  readonly oid: string
  readonly kind: GitKind
  readonly size: number
  readonly sha256?: string
  readonly offset: number
  readonly length: number
  /** CRC-32 of the zlib stream, so a copy that skips inflating still notices damage. */
  readonly crc: number
  /** Kept for trees and commits, whose contents the Hub reads often. */
  readonly bytes?: Uint8Array
}

export interface RawObject {
  readonly kind: GitKind
  readonly bytes: Uint8Array
}

interface DeltaEntry {
  readonly at: number
  readonly delta: Uint8Array
  readonly baseAt?: number
  readonly baseOid?: string
}

/** File contents are not kept: a pack is much larger inflated than a Worker's memory. */
export interface ScannedPack {
  readonly pack: Uint8Array
  readonly objects: Array<PackedObject & { readonly start: number }>
  readonly deltas: Array<DeltaEntry>
}

const TYPE_OF: Readonly<Record<GitKind, number>> = { commit: 1, tree: 2, blob: 3, tag: 4 }
const KIND_OF: Readonly<Record<number, GitKind>> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" }
const HEADER = 12
const TRAILER = 20

const invalid = (message: string): GitDataError => new GitDataError("invalid_pack", message)

/** `size` was declared, so the caller has checked it: a buffer that large is made before anything proves it. */
export function inflateExact(bytes: Uint8Array, size: number): { readonly data: Uint8Array; readonly consumed: number } {
  try {
    const result = nodeZlib.inflateSync(bytes, {
      info: true,
      maxOutputLength: Math.max(1, size),
      // One buffer. Smaller ones are joined at the end, which holds the object twice.
      chunkSize: Math.max(size + 1, 64)
    } as nodeZlib.ZlibOptions) as unknown as { readonly buffer: Uint8Array; readonly engine: { readonly bytesWritten: number } }
    if (result.buffer.byteLength !== size) throw invalid("object size does not match its header")
    return { data: result.buffer, consumed: result.engine.bytesWritten }
  } catch (cause) {
    if (cause instanceof GitDataError) throw cause
    throw invalid("object data is not a valid zlib stream of its declared size")
  }
}

function tooBig(limit: number, actual: number, what: string): GitDataError {
  return new GitDataError("object_too_large", `A ${what} can be at most ${limit} bytes here; one is ${actual}.`, { limit, actual })
}

function tooInflated(limit: number, deltas: boolean): GitDataError {
  return new GitDataError(
    "pack_too_large",
    deltas
      ? `A pack with deltas can inflate to at most ${limit} bytes. Send smaller packs, or packs without deltas.`
      : `A pack this size can inflate to at most ${limit} bytes. Send smaller packs.`,
    { limit }
  )
}

/** The most bytes an object of this kind may have, and what to call it. A delta's own kind is not known. */
function limitOf(kind: GitKind | undefined, limits: PackLimits): readonly [number, string] {
  if (kind === "tree") return [limits.treeBytes, "folder"]
  if (kind === "commit" || kind === "tag") return [limits.commitBytes, "commit or tag"]
  return [limits.objectBytes, "file in a pack"]
}

export function scanPack(pack: Uint8Array, limits: PackLimits): ScannedPack {
  if (pack.byteLength < HEADER + TRAILER || Buffer.from(pack.subarray(0, 4)).toString("latin1") !== "PACK") {
    throw invalid("body is not a Git packfile")
  }
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength)
  if (view.getUint32(4) !== 2) throw invalid(`pack version ${view.getUint32(4)} is not supported`)
  const count = view.getUint32(8)
  if (count > limits.packObjects) {
    throw new GitDataError("pack_too_large", `A pack can hold at most ${limits.packObjects} objects.`, { limit: limits.packObjects, actual: count })
  }
  const end = pack.byteLength - TRAILER
  const trailer = nodeCrypto.createHash("sha1").update(pack.subarray(0, end)).digest("hex")
  if (trailer !== hexOf(pack.subarray(end))) throw invalid("pack checksum does not match")

  const objects: Array<PackedObject & { start: number }> = []
  const deltas: Array<DeltaEntry> = []
  let inflated = 0
  let kept = 0
  let at = HEADER
  for (let i = 0; i < count; i++) {
    const start = at
    if (at >= end) throw invalid("pack is truncated")
    let byte = pack[at++]!
    const type = (byte >> 4) & 7
    let size = byte & 15
    let scale = 16
    while (byte & 0x80) {
      if (at >= end || scale > 2 ** 46) throw invalid("object header is malformed")
      byte = pack[at++]!
      size += (byte & 0x7f) * scale
      scale *= 128
    }
    const [most, what] = limitOf(KIND_OF[type], limits)
    if (size > most) throw tooBig(most, size, what)
    let baseAt: number | undefined
    let baseOid: string | undefined
    if (type === 6) {
      byte = pack[at++]!
      let back = byte & 0x7f
      while (byte & 0x80) {
        if (at >= end || back > 2 ** 40) throw invalid("delta offset is malformed")
        byte = pack[at++]!
        back = (back + 1) * 128 + (byte & 0x7f)
      }
      baseAt = start - back
      if (back <= 0 || baseAt < HEADER) throw invalid("delta offset is out of range")
    } else if (type === 7) {
      if (at + 20 > end) throw invalid("pack is truncated")
      baseOid = hexOf(pack.subarray(at, at + 20))
      at += 20
    } else if (KIND_OF[type] === undefined) {
      throw invalid(`object type ${type} is unknown`)
    }
    // Checked against the declared size, before inflating: a few bytes can declare gigabytes.
    inflated += size
    if (KIND_OF[type] !== "blob") kept += size
    if ((deltas.length > 0 || type >= 6) && inflated > limits.deltaPackInflatedBytes) throw tooInflated(limits.deltaPackInflatedBytes, true)
    if (kept > limits.deltaPackInflatedBytes) throw tooInflated(limits.deltaPackInflatedBytes, false)
    if (inflated > limits.packInflatedBytes) throw tooInflated(limits.packInflatedBytes, false)
    const { data, consumed } = inflateExact(pack.subarray(at, end), size)
    if (type === 6 || type === 7) {
      deltas.push({ at: start, delta: data, ...(baseAt !== undefined ? { baseAt } : {}), ...(baseOid !== undefined ? { baseOid } : {}) })
    } else {
      const kind = KIND_OF[type]!
      objects.push({
        oid: hashObject(kind, data),
        kind,
        size,
        ...(kind === "blob" ? { sha256: sha256Hex(data) } : { bytes: data }),
        start,
        offset: at,
        length: consumed,
        crc: nodeZlib.crc32(pack.subarray(at, at + consumed))
      })
    }
    at += consumed
  }
  if (at !== end) throw invalid("pack has bytes after its last object")
  return { pack, objects, deltas }
}

export function applyDelta(base: Uint8Array, delta: Uint8Array, limit: number, what = "file in a pack"): Uint8Array {
  let at = 0
  const varint = (): number => {
    let value = 0
    let scale = 1
    for (;;) {
      if (at >= delta.byteLength || scale > 2 ** 42) throw invalid("delta header is malformed")
      const byte = delta[at++]!
      value += (byte & 0x7f) * scale
      if (!(byte & 0x80)) return value
      scale *= 128
    }
  }
  if (varint() !== base.byteLength) throw invalid("delta does not match its base")
  const size = varint()
  if (size > limit) throw tooBig(limit, size, what)
  const out = new Uint8Array(size)
  let written = 0
  while (at < delta.byteLength) {
    const op = delta[at++]!
    if (op & 0x80) {
      let offset = 0
      let length = 0
      for (let i = 0; i < 4; i++) if (op & (1 << i)) offset += (delta[at++] ?? 0) * 2 ** (8 * i)
      for (let i = 0; i < 3; i++) if (op & (0x10 << i)) length += (delta[at++] ?? 0) * 2 ** (8 * i)
      if (length === 0) length = 0x10000
      if (offset + length > base.byteLength || written + length > size) throw invalid("delta copies outside its base")
      out.set(base.subarray(offset, offset + length), written)
      written += length
    } else {
      if (op === 0 || at + op > delta.byteLength || written + op > size) throw invalid("delta instruction is malformed")
      out.set(delta.subarray(at, at + op), written)
      at += op
      written += op
    }
  }
  if (written !== size) throw invalid("delta result has the wrong size")
  return out
}

/** Object IDs a thin pack needs from the store before its deltas can resolve. */
export function externalBases(scan: ScannedPack): ReadonlyArray<string> {
  const inside = new Set(scan.objects.map((o) => o.oid))
  return [...new Set(scan.deltas.flatMap((d) => (d.baseOid !== undefined && !inside.has(d.baseOid) ? [d.baseOid] : [])))]
}

/**
 * Resolve every delta. `external` may lack IDs that turn out to be deltas inside this pack.
 * Bases, deltas and results are all in memory together, and may be twice what a pack may inflate to.
 */
export function resolveDeltas(scan: ScannedPack, external: ReadonlyMap<string, RawObject>, limits: PackLimits): ReadonlyArray<RawObject> {
  const byAt = new Map<number, RawObject>()
  const byOid = new Map(external)
  let total = 0
  const beside = [...external.values()].reduce((sum, base) => sum + base.bytes.byteLength, 0) + scan.deltas.reduce((sum, entry) => sum + entry.delta.byteLength, 0)
  for (const entry of scan.objects) {
    const bytes = entry.bytes ?? inflateExact(scan.pack.subarray(entry.offset, entry.offset + entry.length), entry.size).data
    const object = { kind: entry.kind, bytes }
    byAt.set(entry.start, object)
    byOid.set(entry.oid, object)
    total += entry.size
  }
  // Each delta waits on its base, so the order of a hostile pack cannot make this quadratic.
  const waiting = new Map<number | string, Array<DeltaEntry>>()
  for (const entry of scan.deltas) {
    const base = entry.baseAt ?? entry.baseOid!
    const list = waiting.get(base)
    if (list === undefined) waiting.set(base, [entry])
    else list.push(entry)
  }
  let left = scan.deltas.length
  const ready: Array<readonly [number | string, RawObject]> = [...byOid, ...byAt]
  while (ready.length > 0) {
    const [key, base] = ready.pop()!
    const list = waiting.get(key)
    if (list === undefined) continue
    waiting.delete(key)
    for (const entry of list) {
      // The result is of its base's kind, and nothing after this looks at its size again.
      const [most, what] = limitOf(base.kind, limits)
      const bytes = applyDelta(base.bytes, entry.delta, most, what)
      total += bytes.byteLength
      if (total > limits.deltaPackInflatedBytes) throw tooInflated(limits.deltaPackInflatedBytes, true)
      if (beside + total > 2 * limits.deltaPackInflatedBytes) {
        throw new GitDataError("pack_too_large", "The deltas in this pack and the files they build on are too large to hold together. Send smaller packs, or packs without deltas.", { limit: 2 * limits.deltaPackInflatedBytes, actual: beside + total })
      }
      left -= 1
      const object = { kind: base.kind, bytes }
      byAt.set(entry.at, object)
      ready.push([entry.at, object], [hashObject(base.kind, bytes), object])
    }
  }
  if (left > 0) {
    const oid = [...waiting.keys()].find((key) => typeof key === "string")
    throw new GitDataError("invalid_pack", "A delta's base object is in neither the pack nor this project.", oid !== undefined ? { oid } : {})
  }
  return [...byAt.values()]
}

export function packHeader(count: number): Uint8Array {
  const out = Buffer.alloc(HEADER)
  out.write("PACK", 0, "latin1")
  out.writeUInt32BE(2, 4)
  out.writeUInt32BE(count, 8)
  return out
}

export function entryHeader(kind: GitKind, size: number): Uint8Array {
  const out: Array<number> = []
  let rest = Math.floor(size / 16)
  let byte = (TYPE_OF[kind] << 4) | (size % 16)
  while (rest > 0) {
    out.push(byte | 0x80)
    byte = rest % 128
    rest = Math.floor(rest / 128)
  }
  out.push(byte)
  return Uint8Array.from(out)
}

/** The most that `deflateSync` makes of this many bytes, with room for an entry's header. */
const deflateBound = (size: number): number => size + (size >>> 12) + (size >>> 14) + (size >>> 25) + 64

export function writePack(objects: ReadonlyArray<RawObject>): Uint8Array {
  // Written where it stays: joining finished pieces would hold the pack twice.
  const out = Buffer.allocUnsafe(HEADER + TRAILER + objects.reduce((sum, object) => sum + deflateBound(object.bytes.byteLength), 0))
  let at = 0
  const put = (bytes: Uint8Array): void => {
    out.set(bytes, at)
    at += bytes.byteLength
  }
  put(packHeader(objects.length))
  for (const object of objects) {
    put(entryHeader(object.kind, object.bytes.byteLength))
    put(nodeZlib.deflateSync(object.bytes, { chunkSize: deflateBound(object.bytes.byteLength) }))
  }
  put(nodeCrypto.createHash("sha1").update(out.subarray(0, at)).digest())
  return out.subarray(0, at)
}

/**
 * The objects of `scan` as a pack without deltas. Empties `scan` and `external` on the way, so that
 * neither this nor a caller that still names them keeps their bytes in memory with the new pack.
 */
export function packWithoutDeltas(scan: ScannedPack, external: Map<string, RawObject>, limits: PackLimits): Uint8Array {
  return packResolved(scan, external, limits).pack
}

interface ResolvedEntry {
  readonly kind: GitKind
  readonly bytes: Uint8Array
  readonly oid?: string
}

/**
 * Separate function frame so V8 releases `external` bases and `scan.deltas` from stack roots
 * before pack deflation allocates output buffers.
 */
function resolveForPack(
  scan: ScannedPack,
  external: Map<string, RawObject>,
  limits: PackLimits
): Array<ResolvedEntry | undefined> {
  const byAt = new Map<number, ResolvedEntry>()
  let total = 0
  let beside = 0
  for (const base of external.values()) beside += base.bytes.byteLength
  for (const entry of scan.deltas) beside += entry.delta.byteLength

  const waiting = new Map<number | string, Array<DeltaEntry>>()
  for (const entry of scan.deltas) {
    const base = entry.baseAt ?? entry.baseOid!
    const list = waiting.get(base)
    if (list === undefined) waiting.set(base, [entry])
    else list.push(entry)
  }
  const ready: Array<readonly [number | string, RawObject]> = []
  for (const [oid, base] of external) {
    if (waiting.has(oid)) ready.push([oid, base])
  }
  external.clear()

  for (const entry of scan.objects) {
    const bytes = entry.bytes ?? inflateExact(scan.pack.subarray(entry.offset, entry.offset + entry.length), entry.size).data
    const object = { kind: entry.kind, bytes, oid: entry.oid }
    byAt.set(entry.start, object)
    if (waiting.has(entry.start)) ready.push([entry.start, object])
    if (waiting.has(entry.oid)) ready.push([entry.oid, object])
    total += entry.size
  }
  let left = scan.deltas.length
  scan.objects.length = 0
  scan.deltas.length = 0

  while (ready.length > 0) {
    const [key, base] = ready.pop()!
    const list = waiting.get(key)
    if (list === undefined) continue
    waiting.delete(key)
    for (const entry of list) {
      // The result is of its base's kind, and nothing after this looks at its size again.
      const [most, what] = limitOf(base.kind, limits)
      const bytes = applyDelta(base.bytes, entry.delta, most, what)
      total += bytes.byteLength
      if (total > limits.deltaPackInflatedBytes) throw tooInflated(limits.deltaPackInflatedBytes, true)
      if (beside + total > 2 * limits.deltaPackInflatedBytes) {
        throw new GitDataError("pack_too_large", "The deltas in this pack and the files they build on are too large to hold together. Send smaller packs, or packs without deltas.", { limit: 2 * limits.deltaPackInflatedBytes, actual: beside + total })
      }
      left -= 1
      const oid = hashObject(base.kind, bytes)
      const object = { kind: base.kind, bytes, oid }
      byAt.set(entry.at, object)
      if (waiting.has(entry.at)) ready.push([entry.at, object])
      if (waiting.has(oid)) ready.push([oid, object])
    }
  }
  if (left > 0) {
    const oid = [...waiting.keys()].find((key) => typeof key === "string")
    throw new GitDataError("invalid_pack", "A delta's base object is in neither the pack nor this project.", oid !== undefined ? { oid } : {})
  }
  return [...byAt.values()]
}

function writeResolvedPack(resolved: Array<ResolvedEntry | undefined>): { readonly pack: Uint8Array; readonly objects: Array<PackedObject> } {
  const count = resolved.length
  // Single-object fast path (common for large delta blobs): deflate first, release uncompressed
  // bytes before allocating the output pack so we never hold bytes + zbytes + out simultaneously.
  if (count === 1) {
    const obj = resolved[0]!
    resolved[0] = undefined
    const { kind, bytes } = obj
    const oid = obj.oid ?? hashObject(kind, bytes)
    const size = bytes.byteLength
    const sha256 = kind === "blob" ? sha256Hex(bytes) : undefined
    const hdr = entryHeader(kind, size)
    const zbytes = nodeZlib.deflateSync(bytes, { level: 1, chunkSize: deflateBound(size) })
    const crc = nodeZlib.crc32(zbytes)
    const keepBytes = kind !== "blob" ? bytes : undefined
    const out = Buffer.allocUnsafe(HEADER + hdr.byteLength + zbytes.byteLength + TRAILER)
    out.write("PACK", 0, "latin1")
    out.writeUInt32BE(2, 4)
    out.writeUInt32BE(1, 8)
    out.set(hdr, HEADER)
    const offset = HEADER + hdr.byteLength
    out.set(zbytes, offset)
    const end = offset + zbytes.byteLength
    out.set(nodeCrypto.createHash("sha1").update(out.subarray(0, end)).digest(), end)
    return {
      pack: out,
      objects: [{
        oid,
        kind,
        size,
        ...(sha256 !== undefined ? { sha256 } : {}),
        offset,
        length: zbytes.byteLength,
        crc,
        ...(keepBytes !== undefined ? { bytes: keepBytes } : {})
      }]
    }
  }

  let bound = HEADER + TRAILER
  for (let i = 0; i < count; i++) bound += deflateBound(resolved[i]!.bytes.byteLength)
  const out = Buffer.allocUnsafe(bound)
  out.write("PACK", 0, "latin1")
  out.writeUInt32BE(2, 4)
  out.writeUInt32BE(count, 8)
  let at = HEADER
  const objects: Array<PackedObject> = new Array(count)
  for (let i = 0; i < count; i++) {
    const obj = resolved[i]!
    resolved[i] = undefined
    const { kind, bytes } = obj
    const oid = obj.oid ?? hashObject(kind, bytes)
    const size = bytes.byteLength
    const sha256 = kind === "blob" ? sha256Hex(bytes) : undefined
    const hdr = entryHeader(kind, size)
    out.set(hdr, at)
    at += hdr.byteLength
    const offset = at
    const zbytes = nodeZlib.deflateSync(bytes, { level: 1, chunkSize: deflateBound(size) })
    const crc = nodeZlib.crc32(zbytes)
    out.set(zbytes, at)
    at += zbytes.byteLength
    objects[i] = {
      oid,
      kind,
      size,
      ...(sha256 !== undefined ? { sha256 } : {}),
      offset,
      length: zbytes.byteLength,
      crc,
      ...(kind !== "blob" ? { bytes } : {})
    }
  }
  const trailer = nodeCrypto.createHash("sha1").update(out.subarray(0, at)).digest()
  out.set(trailer, at)
  at += TRAILER
  return { pack: out.subarray(0, at), objects }
}

/**
 * Resolve every delta in `scan`, deflate each object directly into a pack without deltas, and
 * return both the pack and its verified `PackedObject` list in a single pass.
 */
export function packResolved(
  scan: ScannedPack,
  external: Map<string, RawObject>,
  limits: PackLimits
): { readonly pack: Uint8Array; readonly objects: Array<PackedObject> } {
  const resolved = resolveForPack(scan, external, limits)
  return writeResolvedPack(resolved)
}

/** A pack of some of another's whole entries, copied without inflating. All of them is the source itself. */
export function copyEntries(
  source: Uint8Array,
  objects: ReadonlyArray<Pick<PackedObject, "oid" | "kind" | "size" | "offset" | "length">>
): { readonly pack: Uint8Array; readonly at: ReadonlyMap<string, { readonly offset: number; readonly length: number }> } {
  const at = new Map<string, { offset: number; length: number }>()
  if (objects.length === Buffer.from(source.buffer, source.byteOffset).readUInt32BE(8)) {
    for (const object of objects) at.set(object.oid, { offset: object.offset, length: object.length })
    return { pack: source, at }
  }
  const headers: Array<Uint8Array> = new Array(objects.length)
  let total = HEADER + TRAILER
  for (let i = 0; i < objects.length; i++) {
    const object = objects[i]!
    const header = entryHeader(object.kind, object.size)
    headers[i] = header
    total += header.byteLength + object.length
  }
  const out = Buffer.allocUnsafe(total)
  out.write("PACK", 0, "latin1")
  out.writeUInt32BE(2, 4)
  out.writeUInt32BE(objects.length, 8)
  let pos = HEADER
  for (let i = 0; i < objects.length; i++) {
    const object = objects[i]!
    const header = headers[i]!
    out.set(header, pos)
    pos += header.byteLength
    const start = pos
    out.set(source.subarray(object.offset, object.offset + object.length), pos)
    pos += object.length
    at.set(object.oid, { offset: start, length: object.length })
  }
  out.set(nodeCrypto.createHash("sha1").update(out.subarray(0, pos)).digest(), pos)
  return { pack: out, at }
}
