// Run with: node --test grove/cloud/check_sandbox.ts
import assert from "node:assert/strict"
import { test } from "node:test"
import { FILES, handleSandbox, MAX_ARCHIVE_BYTES, MAX_COMMAND_BYTES, MAX_LOG_BYTES, SCRIPTS, type Shell } from "./sandbox.ts"

const TOKEN = "test-token-".padEnd(40, "x")
const base64 = (text: string) => Buffer.from(text).toString("base64")
const JOB = { archive: base64("input tar"), command: "echo \"$HOME\"; '`touch /tmp/x`'" }

type Overrides = Partial<Shell> & { readonly exits?: Readonly<Record<string, number>>; readonly log?: string }

/** An in-memory sandbox that records every call. */
function fake(overrides: Overrides = {}) {
  const ids: Array<string> = []
  const calls: Array<string> = []
  const files = new Map<string, string>()
  const outputs: Record<string, string> = {
    [FILES.logOut]: base64(overrides.log ?? "hello\n"),
    [FILES.archiveOut]: base64("output tar")
  }
  const shell: Shell = {
    write: async (path, text) => {
      files.set(path, text)
    },
    read: async (path) => outputs[path] ?? assert.fail(`unexpected read of ${path}`),
    run: async (script) => overrides.exits?.[script] ?? 0,
    destroy: async () => {},
    ...overrides
  }
  const open = (id: string): Shell => {
    ids.push(id)
    return {
      write: (path, text) => (calls.push(`write ${path}`), shell.write(path, text)),
      read: (path) => (calls.push(`read ${path}`), shell.read(path)),
      run: (script, timeoutMs) => (calls.push(script), shell.run(script, timeoutMs)),
      destroy: () => (calls.push("destroy"), shell.destroy())
    }
  }
  return { open, ids, calls, files }
}

function post(body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }): Request {
  return new Request("https://grove.test/v1/sandbox", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body)
  })
}

async function outcome(response: Response): Promise<[number, unknown]> {
  return [response.status, ((await response.json()) as { error?: unknown }).error]
}

test("runs the command in a fresh sandbox and destroys it", async () => {
  const sandbox = fake({ exits: { [SCRIPTS.execute]: 7 } })
  for (let i = 0; i < 2; i++) {
    const response = await handleSandbox(post(JOB), TOKEN, sandbox.open)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { exit_code: 7, log: "hello\n", archive: base64("output tar") })
  }
  assert.equal(new Set(sandbox.ids).size, 2)
  assert.equal(sandbox.calls.filter((call) => call === "destroy").length, 2)
  assert.equal(sandbox.calls.at(-1), "destroy")
})

test("passes the command as a file and never as part of a script", async () => {
  const sandbox = fake()
  await handleSandbox(post(JOB), TOKEN, sandbox.open)
  assert.equal(sandbox.files.get(FILES.command), JOB.command)
  assert.ok(sandbox.calls.every((call) => !call.includes("touch /tmp/x")))
})

test("opens no sandbox without the configured token", async () => {
  const sandbox = fake()
  const wrong: Array<Record<string, string>> = [
    {},
    { authorization: `Bearer ${TOKEN}x` },
    { authorization: `Bearer ${"y".repeat(TOKEN.length)}` },
    { authorization: `Basic ${TOKEN}` },
    { "x-smithers-actor": "ada" }
  ]
  for (const headers of wrong) {
    assert.deepEqual(await outcome(await handleSandbox(post(JOB, headers), TOKEN, sandbox.open)), [401, "unauthenticated"])
  }
  for (const token of [undefined, "", "short"]) {
    const request = post(JOB, { authorization: `Bearer ${token}` })
    assert.deepEqual(await outcome(await handleSandbox(request, token, sandbox.open)), [503, "sandbox_not_configured"])
  }
  assert.equal(sandbox.ids.length, 0)
})

test("refuses malformed and oversized requests before opening a sandbox", async () => {
  const sandbox = fake()
  const cases: Array<[Request, number, string]> = [
    [new Request("https://grove.test/v1/sandbox", { headers: { authorization: `Bearer ${TOKEN}` } }), 405, "method_not_allowed"],
    [post("{"), 400, "invalid_request"],
    [post("null"), 400, "invalid_request"],
    [post({ archive: JOB.archive }), 400, "invalid_request"],
    [post({ ...JOB, command: ["ls"] }), 400, "invalid_request"],
    [post({ ...JOB, command: "  " }), 400, "invalid_command"],
    [post({ ...JOB, command: "a\0b" }), 400, "invalid_command"],
    [post({ ...JOB, command: "a".repeat(MAX_COMMAND_BYTES + 1) }), 413, "command_too_large"],
    [post({ ...JOB, archive: "" }), 400, "invalid_archive"],
    [post({ ...JOB, archive: "abc" }), 400, "invalid_archive"],
    [post({ ...JOB, archive: "ab$=" }), 400, "invalid_archive"],
    [post({ ...JOB, archive: "A".repeat(Math.ceil((MAX_ARCHIVE_BYTES + 1) / 3) * 4) }), 413, "archive_too_large"],
    // No content-length here, so this exercises the streaming limit.
    [post("a".repeat(MAX_ARCHIVE_BYTES * 2)), 413, "request_too_large"]
  ]
  for (const [request, status, code] of cases) {
    assert.deepEqual(await outcome(await handleSandbox(request, TOKEN, sandbox.open)), [status, code])
  }
  assert.equal(sandbox.ids.length, 0)
})

test("reports setup and result failures, then destroys", async () => {
  const cases: Array<[Overrides, number, string]> = [
    [{ exits: { [SCRIPTS.unpack]: 2 } }, 400, "invalid_archive"],
    [{ exits: { [SCRIPTS.pack]: 90 } }, 422, "result_too_large"],
    [{ exits: { [SCRIPTS.pack]: 2 } }, 502, "workspace_unreadable"],
    [{ read: async () => "not base64!" }, 502, "workspace_unreadable"],
    [{ run: async () => Promise.reject(new Error("private detail")) }, 502, "sandbox_failed"]
  ]
  for (const [overrides, status, code] of cases) {
    const sandbox = fake(overrides)
    assert.deepEqual(await outcome(await handleSandbox(post(JOB), TOKEN, sandbox.open)), [status, code])
    assert.equal(sandbox.calls.at(-1), "destroy")
  }
})

test("destroys a sandbox that hangs and makes no later call to it", async () => {
  const never = () => new Promise<never>(() => {})
  for (const overrides of [{ write: never }, { run: never }, { read: never }]) {
    const sandbox = fake(overrides)
    assert.deepEqual(await outcome(await handleSandbox(post(JOB), TOKEN, sandbox.open, 20)), [504, "sandbox_timeout"])
    const made = sandbox.calls.length
    assert.equal(sandbox.calls.at(-1), "destroy")
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(sandbox.calls.length, made)
  }
})

test("retries cleanup once and never reports success without it", async () => {
  let failures = 1
  const flaky = fake({ destroy: async () => { if (failures-- > 0) throw new Error("busy") } })
  assert.equal((await handleSandbox(post(JOB), TOKEN, flaky.open)).status, 200)

  const stuck = fake({ destroy: async () => { throw new Error("busy") } })
  assert.deepEqual(await outcome(await handleSandbox(post(JOB), TOKEN, stuck.open)), [502, "sandbox_cleanup_failed"])
  assert.equal(stuck.calls.filter((call) => call === "destroy").length, 2)
})

test("keeps the end of a long log and marks the cut", async () => {
  const read = async (log: string) => {
    const response = await handleSandbox(post(JOB), TOKEN, fake({ log }).open)
    return ((await response.json()) as { log: string }).log
  }
  const full = "z".repeat(MAX_LOG_BYTES)
  assert.equal(await read(full), full)
  assert.equal(await read(`a${full}`), `[earlier output truncated]\n${full}`)
  assert.equal(await read(""), "")
})
