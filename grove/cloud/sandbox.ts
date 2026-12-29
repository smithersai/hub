/**
 * POST /v1/sandbox: run one command over one workspace in a fresh sandbox.
 *
 * This module imports no Cloudflare package, so node:test can load it.
 * worker.ts supplies the real `Shell`.
 */

export const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
export const MAX_COMMAND_BYTES = 16 * 1024
export const MAX_LOG_BYTES = 64 * 1024
export const MIN_TOKEN_LENGTH = 32
export const COMMAND_SECONDS = 90
/** Covers container start, upload, command, download. Cleanup has its own limit. */
export const DEADLINE_MS = 180_000

// JSON can escape one command byte as six.
const MAX_BODY_BYTES = Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4 + MAX_COMMAND_BYTES * 6 + 1024
const STEP_MS = 30_000
const DESTROY_MS = 15_000
const RESULT_TOO_LARGE = 90

/** The execution adapter. `write` and `read` carry text. `run` resolves to the exit code. */
export interface Shell {
  write(path: string, text: string): Promise<void>
  read(path: string): Promise<string>
  run(script: string, timeoutMs: number): Promise<number>
  destroy(): Promise<void>
}

export interface Job {
  readonly archive: string
  readonly command: string
}

export interface Result {
  /** 124 or 137 means the command passed COMMAND_SECONDS. */
  readonly exit_code: number
  readonly log: string
  readonly archive: string
}

// Every script is a constant. The caller's command reaches the sandbox as a file.
const WORKSPACE = "/workspace/grove"
export const FILES = {
  archiveIn: "/tmp/grove-in.b64",
  command: "/tmp/grove-command.sh",
  logOut: "/tmp/grove-log.b64",
  archiveOut: "/tmp/grove-out.b64"
} as const

export const SCRIPTS = {
  unpack: `mkdir -p ${WORKSPACE} && base64 -d ${FILES.archiveIn} > /tmp/grove-in.tar && ` +
    `tar -C ${WORKSPACE} --no-same-owner -xf /tmp/grove-in.tar && rm -f ${FILES.archiveIn} /tmp/grove-in.tar`,
  // The log goes to a file, so a chatty command cannot fill the Worker's memory.
  execute: `(cd ${WORKSPACE} && env -i PATH="$PATH" HOME=/root LANG=C.UTF-8 ` +
    `timeout --kill-after=5 ${COMMAND_SECONDS} bash ${FILES.command} < /dev/null > /tmp/grove-log 2>&1)`,
  // One byte past the limit tells us that the log was cut.
  pack: `tail -c ${MAX_LOG_BYTES + 1} /tmp/grove-log | base64 -w0 > ${FILES.logOut} && ` +
    `tar -C ${WORKSPACE} --numeric-owner --owner=0 --group=0 -cf /tmp/grove-out.tar . && ` +
    `{ [ "$(stat -c %s /tmp/grove-out.tar)" -le ${MAX_ARCHIVE_BYTES} ] || (exit ${RESULT_TOO_LARGE}); } && ` +
    `base64 -w0 /tmp/grove-out.tar > ${FILES.archiveOut}`
} as const

class Refusal extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

export async function handleSandbox(
  request: Request,
  token: string | undefined,
  open: (id: string) => Shell,
  deadlineMs: number = DEADLINE_MS
): Promise<Response> {
  try {
    if (!token || token.length < MIN_TOKEN_LENGTH) throw new Refusal(503, "sandbox_not_configured")
    if (!(await authorized(request.headers.get("authorization"), token))) throw new Refusal(401, "unauthenticated")
    if (request.method !== "POST") throw new Refusal(405, "method_not_allowed")
    const job = parseJob(await readBody(request))
    return reply(200, await runOnce(job, open, deadlineMs))
  } catch (error) {
    // runOnce has already logged anything unexpected. Its text stays out of the response.
    return error instanceof Refusal
      ? reply(error.status, { error: error.code })
      : reply(502, { error: "sandbox_failed" })
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  })
}

async function authorized(header: string | null, token: string): Promise<boolean> {
  const presented = /^Bearer ([\x21-\x7e]+)$/i.exec(header ?? "")?.[1]
  if (!presented) return false
  // Equal-length digests let the comparison run in constant time on any runtime.
  const [a, b] = await Promise.all([sha256(presented), sha256(token)])
  let difference = 0
  for (let i = 0; i < 32; i++) difference |= a[i]! ^ b[i]!
  return difference === 0
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))
}

async function readBody(request: Request): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw new Refusal(413, "request_too_large")
  if (!request.body) throw new Refusal(400, "invalid_request")
  const reader = request.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })
  let size = 0
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new Refusal(413, "request_too_large")
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal(400, "invalid_request")
  }
}

function parseJob(text: string): Job {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Refusal(400, "invalid_request")
  }
  const { archive, command } = (value ?? {}) as Record<string, unknown>
  if (typeof archive !== "string" || typeof command !== "string") throw new Refusal(400, "invalid_request")
  if (command.trim() === "" || command.includes("\0")) throw new Refusal(400, "invalid_command")
  if (new TextEncoder().encode(command).byteLength > MAX_COMMAND_BYTES) throw new Refusal(413, "command_too_large")
  const bytes = base64Bytes(archive)
  if (!bytes) throw new Refusal(400, "invalid_archive")
  if (bytes > MAX_ARCHIVE_BYTES) throw new Refusal(413, "archive_too_large")
  return { archive, command }
}

/** Decoded size, or null when the text is not canonical base64. */
function base64Bytes(text: string): number | null {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0
  // Searching for one bad character avoids backtracking over megabytes.
  if (text.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(text.slice(0, text.length - padding))) return null
  return (text.length / 4) * 3 - padding
}

async function runOnce(job: Job, open: (id: string) => Shell, deadlineMs: number): Promise<Result> {
  const id = crypto.randomUUID()
  const started = Date.now()
  const shell = open(id)
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Refusal(504, "sandbox_timeout")), deadlineMs)
  let stage = "upload"
  let outcome = "ok"
  const step = <T>(name: string, call: () => Promise<T>): Promise<T> => {
    stage = name
    return within(call, deadline.signal)
  }

  try {
    await step("upload", () => shell.write(FILES.archiveIn, job.archive))
    await step("upload", () => shell.write(FILES.command, job.command))
    if ((await step("unpack", () => shell.run(SCRIPTS.unpack, STEP_MS))) !== 0) {
      throw new Refusal(400, "invalid_archive")
    }
    const exit_code = await step("command", () => shell.run(SCRIPTS.execute, (COMMAND_SECONDS + 10) * 1000))
    const packed = await step("pack", () => shell.run(SCRIPTS.pack, STEP_MS))
    if (packed === RESULT_TOO_LARGE) throw new Refusal(422, "result_too_large")
    if (packed !== 0) throw new Refusal(502, "workspace_unreadable")
    const log = decodeLog(await step("download", () => shell.read(FILES.logOut)))
    const archive = (await step("download", () => shell.read(FILES.archiveOut))).trim()
    // The command ran as root, so check what came back rather than trusting the script.
    const bytes = base64Bytes(archive)
    if (!bytes || bytes > MAX_ARCHIVE_BYTES) throw new Refusal(502, "workspace_unreadable")
    return { exit_code, log, archive }
  } catch (error) {
    outcome = error instanceof Refusal ? error.code : error instanceof Error ? error.name : "unknown"
    throw error
  } finally {
    clearTimeout(timer)
    const destroyed = await destroy(shell)
    // No command, log or archive content belongs in this record.
    console.log(JSON.stringify({
      event: "grove.sandbox", id, stage, outcome, destroyed, durationMs: Date.now() - started
    }))
    // Replaces any result: success promises that the sandbox is gone.
    if (!destroyed) throw new Refusal(502, "sandbox_cleanup_failed")
  }
}

function decodeLog(text: string): string {
  const encoded = text.trim()
  const size = base64Bytes(encoded)
  if (size === null || size > MAX_LOG_BYTES + 1) throw new Refusal(502, "workspace_unreadable")
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
  const decoder = new TextDecoder()
  return size > MAX_LOG_BYTES
    ? `[earlier output truncated]\n${decoder.decode(bytes.subarray(1))}`
    : decoder.decode(bytes)
}

/** Stops waiting at the abort. It never starts a call after one, which could restart a destroyed sandbox. */
function within<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
    call().then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}

async function destroy(shell: Shell): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(new Error("destroy timed out")), DESTROY_MS)
    try {
      await within(() => shell.destroy(), limit.signal)
      return true
    } catch {
      // Try once more. The caller logs and reports a second failure.
    } finally {
      clearTimeout(timer)
    }
  }
  return false
}
