/**
 * `LogStorage` on Amazon S3, for a Cloudflare Worker or Node.
 *
 * Constraints:
 * - AWS S3 general purpose buckets only. The log depends on S3's conditional PUT and its
 *   read-after-write consistency, which S3-compatible services may not share.
 * - The credentials need `s3:GetObject`, `s3:PutObject` and `s3:ListBucket` on this bucket. Without
 *   `ListBucket`, S3 answers 403 for an absent key and a missing log reads as `unavailable`.
 * - A Worker needs a compatibility date of 2024-11-11 or later for `cache: "no-store"`.
 */

import { AwsClient } from "aws4fetch"
import { PushLogError, type Bytes, type GetResult, type LogStorage, type PutResult } from "./log.ts"

export interface S3Options {
  readonly bucket: string
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  /** Covers the whole exchange, body included. */
  readonly timeoutMs?: number
  /** Must send the request once. A layer that retries or caches breaks the log. */
  readonly fetch?: (request: Request) => Promise<Response>
}

/** Dots would break the wildcard TLS certificate, so names with them are refused. */
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const REGION = /^[a-z]{2}(-[a-z]+)+-[0-9]$/
/** No character here needs escaping, and no segment can be `.` or `..`. */
const KEY = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/
/** `If-Match` compares strongly, so a weak ETag would never match. */
const STRONG_ETAG = /^"[\x21\x23-\x7e]+"$/

const unavailable = (message: string, cause?: unknown): PushLogError => new PushLogError("unavailable", message, { cause })

function strongEtag(response: Response): string | null {
  const etag = response.headers.get("etag")
  return etag !== null && STRONG_ETAG.test(etag) ? etag : null
}

async function readBody(response: Response, maxBytes: number): Promise<Bytes> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel()
    throw unavailable(`S3 object is larger than ${maxBytes} bytes`)
  }
  const chunks: Array<Uint8Array> = []
  let size = 0
  const reader = response.body?.getReader()
  while (reader !== undefined) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      await reader.cancel()
      throw unavailable(`S3 object is larger than ${maxBytes} bytes`)
    }
    chunks.push(value)
  }
  const body = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    body.set(chunk, at)
    at += chunk.length
  }
  return body
}

/** S3's own error code, such as `NoSuchKey`. The rest of the body stays out of diagnostics. */
async function errorCode(response: Response): Promise<string> {
  try {
    const text = new TextDecoder().decode(await readBody(response, 16 * 1024))
    return /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(text)?.[1] ?? "no error code"
  } catch {
    return "unreadable error"
  }
}

export class S3Storage implements LogStorage {
  readonly #client: AwsClient
  readonly #origin: string
  readonly #timeoutMs: number
  readonly #fetch: (request: Request) => Promise<Response>

  constructor(options: S3Options) {
    if (!BUCKET.test(options.bucket) || !REGION.test(options.region)) throw new PushLogError("invalid", "invalid S3 bucket or region")
    if (!options.accessKeyId || !options.secretAccessKey) throw new PushLogError("invalid", "S3 credentials are missing")
    this.#client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken === undefined ? {} : { sessionToken: options.sessionToken }),
      service: "s3",
      region: options.region,
    })
    this.#origin = `https://${options.bucket}.s3.${options.region}.amazonaws.com`
    this.#timeoutMs = options.timeoutMs ?? 60_000
    // A Worker rejects `fetch` called as a method of another object.
    this.#fetch = options.fetch ?? ((request) => fetch(request))
  }

  async get(key: string, maxBytes: number, ifNoneMatch?: string): Promise<GetResult> {
    const request = await this.#sign("GET", key, ifNoneMatch === undefined ? {} : { "if-none-match": ifNoneMatch })
    try {
      const response = await this.#fetch(request)
      if (response.status === 200) {
        const etag = strongEtag(response)
        if (etag === null) {
          await response.body?.cancel()
          throw unavailable("S3 returned no usable ETag")
        }
        return { status: "found", body: await readBody(response, maxBytes), etag }
      }
      if (response.status === 304 && ifNoneMatch !== undefined) return { status: "unchanged" }
      const code = await errorCode(response)
      if (response.status === 404 && code === "NoSuchKey") return { status: "missing" }
      throw unavailable(`S3 read failed: ${response.status} ${code}`)
    } catch (error) {
      throw error instanceof PushLogError ? error : unavailable("S3 read failed", error)
    }
  }

  async put(key: string, body: Bytes, sha256: string, ifMatch: string | null): Promise<PutResult> {
    const request = await this.#sign(
      "PUT",
      key,
      {
        "content-type": "application/octet-stream",
        // S3 refuses a body that does not have this digest, so a 200 confirms these exact bytes.
        "x-amz-content-sha256": sha256,
        ...(ifMatch === null ? { "if-none-match": "*" } : { "if-match": ifMatch }),
      },
      body,
    )
    // Sent once, never through `AwsClient.fetch`, which retries. The log must see every unknown result.
    let response: Response
    try {
      response = await this.#fetch(request)
    } catch (cause) {
      return { status: "unknown", cause }
    }
    if (response.status === 200) {
      const etag = strongEtag(response)
      await response.body?.cancel().catch(() => undefined)
      return etag === null ? { status: "unknown", cause: new Error("S3 returned no usable ETag") } : { status: "written", etag }
    }
    const code = await errorCode(response)
    if (response.status === 412 || response.status === 409) return { status: "conflict" }
    const message = `S3 write failed: ${response.status} ${code}`
    if (response.status >= 500) return { status: "unknown", cause: new Error(message) }
    throw unavailable(message)
  }

  async #sign(method: "GET" | "PUT", key: string, headers: Record<string, string>, body?: Bytes): Promise<Request> {
    if (key.length > 1024 || !KEY.test(key)) throw new PushLogError("invalid", "invalid S3 key")
    return this.#client.sign(`${this.#origin}/${key}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      cache: "no-store",
      redirect: "manual", // Following one would send the write to a host this code did not choose.
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
  }
}
