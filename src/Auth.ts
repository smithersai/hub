/**
 * Signed HMAC-SHA256 bearer token minting and constant-time verification.
 *
 * Format: `sh1.<base64url(payloadJson)>.<base64url(hmacSha256)>`
 * No secret material ever appears in errors, logs, or spans.
 */
import * as nodeCrypto from "node:crypto"

export interface AuthTokenPayload {
  readonly actor: string
  readonly expMs: number
  readonly iatMs: number
  readonly repos?: ReadonlyArray<string> | undefined
}

export type VerifyTokenResult =
  | { readonly ok: true; readonly payload: AuthTokenPayload }
  | { readonly ok: false; readonly reason: "malformed" | "invalid_signature" | "expired" }

function b64urlEncode(bytes: Uint8Array | string): string {
  const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes)
  return buf.toString("base64url")
}

function b64urlDecode(str: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return undefined
  try {
    return Buffer.from(str, "base64url")
  } catch {
    return undefined
  }
}

export function signAuthToken(secret: string, payload: AuthTokenPayload): string {
  if (secret.length < 16) {
    throw new Error("auth signing secret must be at least 16 characters")
  }
  const encodedPayload = b64urlEncode(JSON.stringify(payload))
  const signingInput = `sh1.${encodedPayload}`
  const sig = nodeCrypto.createHmac("sha256", secret).update(signingInput).digest()
  return `${signingInput}.${b64urlEncode(sig)}`
}

export function verifyAuthToken(secret: string, token: string, nowMs: number): VerifyTokenResult {
  const parts = token.split(".")
  if (parts.length !== 3 || parts[0] !== "sh1") {
    return { ok: false, reason: "malformed" }
  }
  const encodedPayload = parts[1]!
  const encodedSig = parts[2]!
  const sigBuf = b64urlDecode(encodedSig)
  if (!sigBuf || sigBuf.length !== 32) {
    return { ok: false, reason: "malformed" }
  }
  const expectedSig = nodeCrypto.createHmac("sha256", secret).update(`sh1.${encodedPayload}`).digest()
  if (!nodeCrypto.timingSafeEqual(sigBuf, expectedSig)) {
    return { ok: false, reason: "invalid_signature" }
  }
  const payloadBuf = b64urlDecode(encodedPayload)
  if (!payloadBuf) {
    return { ok: false, reason: "malformed" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payloadBuf.toString("utf8"))
  } catch {
    return { ok: false, reason: "malformed" }
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { actor?: unknown }).actor !== "string" ||
    (parsed as { actor: string }).actor.length === 0 ||
    typeof (parsed as { expMs?: unknown }).expMs !== "number" ||
    typeof (parsed as { iatMs?: unknown }).iatMs !== "number"
  ) {
    return { ok: false, reason: "malformed" }
  }
  const payload = parsed as AuthTokenPayload
  if (nowMs >= payload.expMs) {
    return { ok: false, reason: "expired" }
  }
  return { ok: true, payload }
}
