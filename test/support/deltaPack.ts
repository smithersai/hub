/** A thin pack by hand, so a test decides what a delta copies and what it carries. */
import { createHash } from "node:crypto"
import { deflateSync } from "node:zlib"
import { hashObject } from "../../src/internal/gitObject.ts"
import { packHeader } from "../../src/internal/gitPack.ts"

function varint(value: number): Array<number> {
  const out: Array<number> = []
  for (; value >= 128; value = Math.floor(value / 128)) out.push((value % 128) | 0x80)
  return [...out, value]
}

/** A delta that copies the first `copied` bytes of `base`, then adds `added`. */
function delta(base: Uint8Array, copied: number, added: Uint8Array): Uint8Array {
  const parts: Array<Uint8Array> = [Uint8Array.from([...varint(base.byteLength), ...varint(copied + added.byteLength)])]
  for (let at = 0; at < copied; at += 0xffff) {
    const length = Math.min(0xffff, copied - at)
    parts.push(Uint8Array.from([0xbf, at & 255, (at >> 8) & 255, (at >> 16) & 255, Math.floor(at / 2 ** 24), length & 255, length >> 8]))
  }
  for (let at = 0; at < added.byteLength; at += 127) {
    const piece = added.subarray(at, at + 127)
    parts.push(Uint8Array.of(piece.byteLength), piece)
  }
  return Buffer.concat(parts)
}

export interface Change {
  /** What the base is, a file if nothing is said. */
  readonly kind?: "blob" | "tree" | "commit"
  readonly base: Uint8Array
  readonly copied: number
  readonly added: Uint8Array
}

/** Deltas against objects the project must already have. */
export function deltaPack(...changes: ReadonlyArray<Change>): Uint8Array {
  const parts: Array<Uint8Array> = [packHeader(changes.length)]
  for (const { kind = "blob", base, copied, added } of changes) {
    const bytes = delta(base, copied, added)
    const header = [(7 << 4) | (bytes.byteLength % 16) | 0x80, ...varint(Math.floor(bytes.byteLength / 16))]
    parts.push(Uint8Array.from(header), Buffer.from(hashObject(kind, base), "hex"), deflateSync(bytes))
  }
  const body = Buffer.concat(parts)
  return Buffer.concat([body, createHash("sha1").update(body).digest()])
}
