/** The upload in `docs/fs-protocol.md` for a file over `objectBytes`, as a daemon does it. */
import { createHash } from "node:crypto"
import { createDeflate } from "node:zlib"

export const fileId = (content: Uint8Array): string => createHash("sha1").update(`blob ${content.byteLength}\0`).update(content).digest("hex")

export function* pieces(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let i = 0; i < bytes.byteLength; i += size) yield bytes.subarray(i, i + size)
}

/** Random bytes, which do not compress, made a chunk at a time so the sender stays small too. */
function* content(size: number, seed: number): Generator<Buffer> {
  for (let at = 0, i = 0; at < size; i++) {
    const chunk = Buffer.concat(Array.from({ length: 2_048 }, (_, k) => createHash("sha512").update(`${seed} ${i} ${k}`).digest()))
    yield chunk.subarray(0, Math.min(chunk.length, size - at))
    at += chunk.length
  }
}

/** One request below `/v1/fs`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer<R> = R & { readonly status: number; readonly json: any }
export type Send<R> = (method: string, path: string, body?: unknown) => Promise<Answer<R>>

export async function sendLarge<R>(call: Send<R>, project: string, size: number, seed: number): Promise<{ readonly oid: string; readonly reply: Answer<R> }> {
  const { partBytes } = (await call("GET", "")).json.limits
  const hash = createHash("sha1").update(`blob ${size}\0`)
  const parts: Array<string> = []
  let held: Array<Buffer> = []
  let bytes = 0
  const send = async (last: boolean): Promise<void> => {
    let all = Buffer.concat(held)
    while (all.length >= partBytes || (last && all.length > 0)) {
      const r = await call("POST", `/projects/${project}/parts`, new Uint8Array(all.subarray(0, partBytes)))
      if (r.status !== 200) throw new Error(`part: ${r.status} ${JSON.stringify(r.json)}`)
      parts.push(r.json.part)
      all = all.subarray(partBytes)
    }
    held = [all]
    bytes = all.length
  }
  const deflate = createDeflate({ level: 1 })
  const written = (async () => {
    for (const chunk of content(size, seed)) {
      hash.update(chunk)
      if (!deflate.write(chunk)) await new Promise((resolve) => deflate.once("drain", resolve))
    }
    deflate.end()
  })()
  for await (const chunk of deflate) {
    held.push(chunk as Buffer)
    bytes += (chunk as Buffer).length
    if (bytes >= partBytes) await send(false)
  }
  await written
  await send(true)
  const oid = hash.digest("hex")
  return { oid, reply: await call("POST", `/projects/${project}/files`, { oid, size, parts }) }
}
