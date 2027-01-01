import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

import { Effect } from "effect"
import {
  BellpostError,
  decode,
  type ToolName,
  type Arguments,
  type Output as Result,
  type Activity,
} from "../src/protocol"
export {
  BellpostError,
  type ToolName,
  type Arguments,
  type Input,
  type Output,
  type Activity,
} from "../src/protocol"
type Json = Record<string, unknown>
const reply = z.record(z.string(), z.unknown())

// A shared connect may outlive a single wait; cancellation still ends that caller immediately.
function interruptible<T>(work: Promise<T>, signal?: AbortSignal) {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel))
  })
}

export type WatchOptions = {
  after?: number
  channel?: string
  kind?: string
  signal?: AbortSignal
  intervalMs?: number
  when?: (event: Activity) => boolean
}

/** One client per identity. Never put the bearer token into the URL. */
export class Bellpost {
  private client = new Client({ name: "bellpost-sdk", version: "0.3.0" })
  private connecting?: Promise<void>
  private base: string
  #token: string
  private workspace: string

  constructor(origin: string, token: string, workspace = "default") {
    const url = new URL(origin)
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
      throw new Error("Use HTTPS or local loopback.")
    if (!token || url.username || url.password)
      throw new Error("Provide a Bellpost origin and separate agent token.")
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(workspace)) throw new Error("Invalid workspace name.")
    this.base = url.origin
    this.workspace = workspace
    this.#token = token
  }

  private get headers() {
    return { Authorization: "Bearer " + this.#token, "X-Bellpost-Workspace": this.workspace }
  }
  private async connect() {
    this.connecting ??= this.client
      .connect(
        new StreamableHTTPClientTransport(new URL("/mcp", this.base), {
          requestInit: { headers: this.headers, redirect: "error" },
        }),
      )
      .catch((error) => {
        this.connecting = undefined
        throw error
      })
    await this.connecting
  }
  async call<K extends ToolName>(tool: K, ...args: Arguments<K>): Promise<Result<K>> {
    return decode(tool, await this.raw(tool, args[0]))
  }
  effect<K extends ToolName>(tool: K, ...args: Arguments<K>): Effect.Effect<Result<K>, BellpostError> {
    return Effect.tryPromise({
      try: async (signal) => decode(tool, await this.raw(tool, args[0], signal)),
      catch: (cause) =>
        cause instanceof BellpostError
          ? cause
          : new BellpostError({
              code: "transport",
              message: cause instanceof Error ? cause.message : "Request failed.",
            }),
    })
  }
  async raw(tool: string, args: Json = {}, signal?: AbortSignal): Promise<Json> {
    await interruptible(this.connect(), signal)
    const result = await interruptible(
      this.client.callTool({ name: tool, arguments: args }, { signal }),
      signal,
    )
    if (result.isError) {
      const first = result.content[0]
      throw new BellpostError({
        code: z.object({ code: z.string() }).safeParse(result.structuredContent).data?.code ?? "rejected",
        message: first?.type === "text" ? first.text : "Bellpost tool call failed.",
      })
    }
    return reply.parse(result.structuredContent)
  }
  async tools() {
    await this.connect()
    return (await this.client.listTools()).tools
  }
  async upload(file: File, requestId?: string) {
    const integrity: Record<string, string> = {}
    if (requestId !== undefined) {
      const digest = sha256.create()
      for await (const chunk of file.stream()) digest.update(chunk)
      integrity["Idempotency-Key"] = requestId
      integrity["X-Content-SHA256"] = bytesToHex(digest.digest())
    }
    const res = await fetch(this.base + "/mcp/files", {
      method: "POST",
      headers: { ...this.headers, ...integrity, "X-Filename": encodeURIComponent(file.name) },
      body: file,
      redirect: "error",
    })
    if (!res.ok) throw new Error("Upload failed (" + res.status + ")")
    return z
      .object({ file: z.object({ id: z.string(), name: z.string(), type: z.string(), size: z.number() }) })
      .parse(await res.json()).file
  }
  async download(id: string) {
    const res = await fetch(this.base + "/mcp/files/" + encodeURIComponent(id), {
      headers: this.headers,
      redirect: "error",
    })
    if (!res.ok || !res.body) throw new Error("Download failed (" + res.status + ")")
    return res.body
  }
  /** Return the first matching event, or null if cancelled or timed out. */
  async wait(options: WatchOptions & { timeoutMs?: number } = {}) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    for await (const event of this.watch({ ...options, signal })) return event
    return null
  }
  async *watch(options: WatchOptions = {}) {
    const { signal, channel, kind } = options
    let after = options.after ?? 0
    while (!signal?.aborted) {
      let batch
      try {
        batch = decode("read_events", await this.raw("read_events", { after, channel, kind }, signal))
      } catch (error) {
        if (signal?.aborted) return
        throw error
      }
      for (const event of batch.events) {
        if (signal?.aborted) return
        if (!options.when || options.when(event)) yield event
      }
      after = batch.cursor
      if (batch.events.length < 50 && !signal?.aborted)
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", finish)
            resolve()
          }
          const timer = setTimeout(finish, Math.max(500, options.intervalMs ?? 3000))
          signal?.addEventListener("abort", finish, { once: true })
        })
    }
  }
  async close() {
    await this.client.close()
  }
}
