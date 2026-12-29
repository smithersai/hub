/**
 * Development preview of the Grove backend on Cloudflare.
 *
 * The Hub's SQLite file lives on the container's own disk. Every project is
 * lost when the container sleeps, restarts or is redeployed. Until durable
 * storage exists, the Worker answers 503 unless GROVE_DISPOSABLE_PREVIEW is
 * exactly "true".
 */

import { Files } from "@cloudflare/sandbox"
import { DurableObject } from "cloudflare:workers"
import { handleSandbox, type Shell } from "./sandbox.ts"

const HUB_PORT = 7780
const HUB_NAME = "grove-preview"

export interface Env {
  readonly GROVE_DISPOSABLE_PREVIEW?: string
  /** Worker secret, at least 16 bytes. Signs and verifies Hub bearer tokens. */
  readonly SMITHERS_HUB_AUTH_SECRET?: string
  /** Worker secret, at least 32 characters. Never passed to a container. */
  readonly GROVE_SANDBOX_TOKEN?: string
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./worker.ts")
      durableNamespaces: "HubContainer" | "GroveSandbox"
    }
  }
}

/** One warm cache per named instance. Concurrent cold requests share startup.
 * Only the health check retries. Never replay a mutation after a timeout. */
export class HubContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined

  private async prepare(container: Container, secret: string) {
    const image = container.images.hub
    if (!image) throw new Error("Hub image missing")
    container.start({ image, enableInternet: false, env: { SMITHERS_HUB_AUTH_SECRET: secret } })
    await container.setInactivityTimeout(30 * 60_000)
    const port = container.getTcpPort(HUB_PORT)
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const result = await port.fetch("http://localhost/v1/health", { signal: AbortSignal.timeout(1000) })
        await result.body?.cancel()
        if (result.ok) return
      } catch {
        if (!container.running) break
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    await container.destroy()
    throw new Error("Hub failed to start")
  }

  override async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container
    const secret = this.env.SMITHERS_HUB_AUTH_SECRET
    if (!container || !secret) return refuse(503, "hub_unavailable")
    if (!container.running && !this.starting) {
      this.starting = this.prepare(container, secret).finally(() => { this.starting = undefined })
    }
    await this.starting
    const url = new URL(request.url)
    url.protocol = "http:"
    url.host = "localhost"
    return container.getTcpPort(HUB_PORT).fetch(new Request(url, request))
  }
}

/** Each request gets a fresh random ID. No credentials enter this container. */
export class GroveSandbox extends DurableObject<Env> {
  private active() {
    const container = this.ctx.container
    if (!container || !container.running) throw new Error("sandbox unavailable")
    return container
  }

  async write(path: string, text: string): Promise<void> {
    const container = this.ctx.container
    const image = container?.images.workspace
    if (!container || !image) throw new Error("sandbox image missing")
    if (!container.running) {
      container.start({ image, enableInternet: false })
      await container.setInactivityTimeout(300_000)
    }
    await new Files(container).writeFile(path, text)
  }

  async read(path: string): Promise<string> {
    const response = await new Files(this.active()).readFile(path)
    if (!response.ok || !response.body) throw new Error("sandbox output unavailable")
    // The caller controls files in the sandbox, including the nominal log.
    const reader = response.body.getReader()
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let bytes = 0
    let body = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return body + decoder.decode()
      bytes += value.byteLength
      if (bytes > 12 * 1024 * 1024) {
        await reader.cancel()
        throw new Error("sandbox result too large")
      }
      body += decoder.decode(value, { stream: true })
    }
  }

  async run(script: string, timeout: number): Promise<number> {
    const process = await this.active().exec(["/bin/bash", "-c", script], {
      signal: AbortSignal.timeout(timeout), stdout: "ignore", stderr: "ignore"
    })
    return process.exitCode
  }

  async destroy(): Promise<void> {
    const container = this.ctx.container
    if (container?.running) await container.destroy()
  }
}

function openShell(ctx: ExecutionContext, id: string): Shell {
  const instance = ctx.exports.GroveSandbox.getByName(id)
  return {
    write: (path, text) => instance.write(path, text),
    read: (path) => instance.read(path),
    run: (script, timeout) => instance.run(script, timeout),
    destroy: () => instance.destroy()
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return refuse(403, "https_required")
    }
    if (env.GROVE_DISPOSABLE_PREVIEW !== "true") return refuse(503, "preview_disabled")

    if (url.pathname === "/v1/sandbox") {
      const response = handleSandbox(request, env.GROVE_SANDBOX_TOKEN, (id) => openShell(ctx, id))
      // Gives cleanup a grace period if the client disconnects.
      ctx.waitUntil(response)
      return response
    }

    // GET /v1/fs itself is the protocol negotiation route.
    if (url.pathname === "/v1/fs" || /^\/v1\/(?:fs|git)\//.test(url.pathname)) {
      if (new TextEncoder().encode(env.SMITHERS_HUB_AUTH_SECRET ?? "").byteLength < 16) {
        return refuse(503, "hub_not_configured")
      }
      try {
        return await ctx.exports.HubContainer.getByName(HUB_NAME).fetch(request)
      } catch (error) {
        console.error(JSON.stringify({
          event: "grove.hub", outcome: error instanceof Error ? error.name : "unknown"
        }))
        return refuse(503, "hub_unavailable")
      }
    }
    return refuse(404, "route_not_found")
  }
} satisfies ExportedHandler<Env>

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } })
}
