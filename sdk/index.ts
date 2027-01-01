import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

export type Output = Record<string, unknown>
const reply = z.record(z.string(), z.unknown())
const page = z.object({
  events: z.array(
    z.object({
      id: z.number(),
      kind: z.string(),
      actor: z.string(),
      createdAt: z.number(),
      channel: z.string().nullable(),
      payload: reply,
    }),
  ),
  cursor: z.number(),
})
export type Activity = z.infer<typeof page>["events"][number]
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
  private client = new Client({ name: "bellpost-sdk", version: "0.2.0" })
  private connecting?: Promise<void>
  private base: string
  #token: string

  constructor(origin: string, token: string) {
    const url = new URL(origin)
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
      throw new Error("Use HTTPS or local loopback.")
    if (!token || url.username || url.password)
      throw new Error("Provide a Bellpost origin and separate agent token.")
    this.base = url.origin
    this.#token = token
  }

  private get headers() {
    return { Authorization: "Bearer " + this.#token }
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
  async call(tool: string, args: Output = {}): Promise<Output> {
    await this.connect()
    const result = await this.client.callTool({ name: tool, arguments: args })
    if (result.isError) {
      const first = result.content[0]
      throw new Error(first?.type === "text" ? first.text : "Bellpost tool call failed.")
    }
    return reply.parse(result.structuredContent)
  }
  async tools() {
    await this.connect()
    return (await this.client.listTools()).tools
  }
  async upload(file: File) {
    const res = await fetch(this.base + "/mcp/files", {
      method: "POST",
      headers: { ...this.headers, "X-Filename": encodeURIComponent(file.name) },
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
      const batch = page.parse(await this.call("read_events", { after, channel, kind }))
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
