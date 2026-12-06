/**
 * Deterministic adversarial fuzz input generators for `@smithers/hub`.
 */

export interface FuzzRng {
  readonly next: () => number
  readonly int: (max: number) => number
  readonly pick: <T>(arr: ReadonlyArray<T>) => T
}

export function readFuzzSeed(fallback = 0x51a7f00d): number {
  const parsed = Number.parseInt(process.env.HUB_FUZZ_SEED ?? "", 10)
  return Number.isFinite(parsed) && parsed !== 0 ? parsed >>> 0 : fallback
}

export function makeFuzzRng(seed: number): FuzzRng {
  let x = (seed >>> 0) || 0x9e3779b9
  const next = () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return x >>> 0
  }
  const int = (max: number) => (max <= 0 ? 0 : next() % max)
  const pick = <T>(arr: ReadonlyArray<T>): T => arr[int(arr.length)]!
  return { next, int, pick }
}

export const VALID_ACTOR_RE = /^[A-Za-z0-9._@:-]{1,128}$/
export const VALID_SHA_RE = /^[0-9a-f]{64}$/i

const ADVERSARIAL_ACTORS = [
  "",
  " ",
  "..",
  "../admin",
  "alice/bob",
  "alice\\bob",
  "alice\0bob",
  "alice\nbob",
  "alice\rbob",
  "alice' OR '1'='1",
  "alice\"; DROP TABLE kv;--",
  "alice%2fadmin",
  "alice%00",
  "alice*",
  "alice?",
  "alice%_",
  "stacks/other/x",
  "a".repeat(129),
  "a".repeat(512),
  "\u0000",
  "\u001f",
  "\u007f",
  "al\u202eice",
  "alice\ud800",
  "alice$bob",
  "alice;id",
  "alice|cat",
  "alice`id`"
] as const

const VALID_ACTOR_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._@:-"
const EVIL_CHARS = "/\\\0\n\r\t '\"`;|$*?%<>{}[]()!#&+=~^"
const HEX_CHARS = "0123456789abcdefABCDEF"

export function genAdversarialActor(rng: FuzzRng, idx: number): string {
  const mode = rng.int(5)
  if (mode === 0) return rng.pick(ADVERSARIAL_ACTORS)
  if (mode === 1) {
    const baseLen = 1 + rng.int(16)
    let s = ""
    for (let j = 0; j < baseLen; j++) s += VALID_ACTOR_CHARS[rng.int(VALID_ACTOR_CHARS.length)]
    const pos = rng.int(s.length + 1)
    const evil = EVIL_CHARS[rng.int(EVIL_CHARS.length)]!
    return `${s.slice(0, pos)}${evil}${s.slice(pos)}`
  }
  if (mode === 2) {
    return `u${idx}_${"x".repeat(129 + rng.int(64))}`
  }
  if (mode === 3) {
    const len = 1 + rng.int(32)
    let s = ""
    for (let j = 0; j < len; j++) s += VALID_ACTOR_CHARS[rng.int(VALID_ACTOR_CHARS.length)]
    return s === "owner" ? `fuzz_actor_${idx}` : s
  }
  const len = 1 + rng.int(24)
  let s = ""
  for (let j = 0; j < len; j++) s += String.fromCharCode(rng.int(128))
  return s
}

export function tamperAuthToken(token: string, rng: FuzzRng): string {
  const kind = rng.int(4)
  if (kind === 0) {
    const last = token.charCodeAt(token.length - 1)
    const alt = last === 65 ? "B" : "A"
    return `${token.slice(0, -1)}${alt}`
  }
  if (kind === 1) return token.slice(0, Math.max(1, token.length - 1 - rng.int(10)))
  if (kind === 2) return `sh2.${token.slice(4)}`
  return `${token}.extra`
}

export function genAdversarialBlobHash(rng: FuzzRng, realSha: string): string {
  const kind = rng.int(6)
  if (kind === 0) {
    return rng.pick([
      "../../etc/passwd",
      `${realSha}/../x`,
      `${realSha}\0`,
      `${realSha}%2f..`,
      "..".repeat(32),
      "0".repeat(63),
      "0".repeat(65),
      "g".repeat(64),
      ""
    ])
  }
  if (kind === 1) {
    let h = ""
    for (let j = 0; j < 64; j++) h += HEX_CHARS[rng.int(HEX_CHARS.length)]
    return h
  }
  if (kind === 2) {
    let h = ""
    for (let j = 0; j < realSha.length; j++) {
      h += rng.int(2) === 0 ? realSha[j]!.toUpperCase() : realSha[j]!
    }
    return h
  }
  const len = rng.int(80)
  let h = ""
  for (let j = 0; j < len; j++) h += String.fromCharCode(33 + rng.int(90))
  return h
}

export function genEvilPath(rng: FuzzRng, idx: number): string {
  return rng.pick([
    "",
    "/",
    "///",
    ".",
    "..",
    `a/../b${idx}`,
    `a/./b${idx}`,
    `a//b${idx}`,
    `a\0b${idx}`,
    `a\ud800b${idx}`,
    `../escape-${idx}`
  ])
}

export function mutateSfs1Bytes(base: Uint8Array, rng: FuzzRng): Uint8Array {
  const mode = rng.int(5)
  if (mode === 0) return base.subarray(0, rng.int(base.byteLength))
  if (mode === 1) {
    const out = new Uint8Array(base.byteLength + 1 + rng.int(16))
    out.set(base, 0)
    return out
  }
  const copy = new Uint8Array(base)
  const flips = 1 + rng.int(4)
  for (let f = 0; f < flips; f++) {
    const idx = rng.int(copy.byteLength)
    copy[idx] = copy[idx]! ^ (1 << rng.int(8))
  }
  if (mode === 2) {
    copy[rng.int(Math.min(16, copy.byteLength))] = 0xff
  }
  return copy
}
