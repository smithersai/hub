/** Pure pkt-line framing for Git's smart HTTP transport. */
export type Packet = Uint8Array | "flush" | "delim" | "end"

const text = new TextDecoder()

export function packet(line: string | Uint8Array): Uint8Array {
  const body = typeof line === "string" ? Buffer.from(line) : line
  return Buffer.concat([Buffer.from((body.byteLength + 4).toString(16).padStart(4, "0")), body])
}

export const FLUSH: Uint8Array = Buffer.from("0000")
export const DELIM: Uint8Array = Buffer.from("0001")

/** Read packets until the first flush. `rest` is everything after it. */
export function readUntilFlush(bytes: Uint8Array): { readonly lines: ReadonlyArray<string>; readonly rest: Uint8Array } {
  const lines: Array<string> = []
  let at = 0
  while (at < bytes.byteLength) {
    const head = text.decode(bytes.subarray(at, at + 4))
    if (!/^[0-9a-fA-F]{4}$/.test(head)) throw new Error("malformed pkt-line")
    const length = Number.parseInt(head, 16)
    if (length === 0) return { lines, rest: bytes.subarray(at + 4) }
    if (length === 1) {
      lines.push("\u0001")
      at += 4
      continue
    }
    if (length < 4 || at + length > bytes.byteLength) throw new Error("malformed pkt-line")
    lines.push(text.decode(bytes.subarray(at + 4, at + length)).replace(/\n$/, ""))
    at += length
  }
  return { lines, rest: new Uint8Array(0) }
}

/** Side-band channel 1, at most 65,515 bytes of data per packet. */
export function sideband(data: Uint8Array): Uint8Array {
  const parts: Array<Uint8Array> = []
  for (let at = 0; at < data.byteLength; at += 65515) {
    parts.push(packet(Buffer.concat([Buffer.from([1]), data.subarray(at, at + 65515)])))
  }
  return Buffer.concat(parts)
}

export function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> {
  return Buffer.concat(parts)
}

/** Git can only send a password: move it to where the Hub reads tokens. */
export function withBearer(request: Request): Request {
  const header = request.headers.get("authorization")
  if (header === null || !/^basic /i.test(header)) return request
  const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8")
  const headers = new Headers(request.headers)
  headers.set("authorization", `Bearer ${decoded.slice(decoded.indexOf(":") + 1)}`)
  return new Request(request.url, { headers })
}
