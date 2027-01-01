import { z } from "zod"

export type Transport = (url: string, init: RequestInit) => Promise<Response>
export type SlackMetadata = { change?: "edit" | "delete"; original: string; version: number; files?: string[] }
export type SharedFile = { id: string; name: string; size: number }
const timestamp = z.string().regex(/^\d+\.\d+$/)
const fileId = z.string().regex(/^F[A-Z0-9]+$/)
const fileLimit = 10 * 1024 * 1024
const envelope = z.object({
  type: z.literal("message"),
  channel: z.string(),
  ts: timestamp.optional(),
  event_ts: timestamp.optional(),
  subtype: z.string().optional(),
  message: z.unknown().optional(),
  deleted_ts: timestamp.optional(),
})
const content = z.object({
  user: z.string(),
  ts: timestamp,
  thread_ts: timestamp.optional(),
  text: z.string().trim().default(""),
  subtype: z.enum(["thread_broadcast", "file_share"]).optional(),
  bot_id: z.never().optional(),
  app_id: z.never().optional(),
  files: z.array(z.object({ id: fileId })).optional(),
})

export function incomingSlack(
  payload: unknown,
  channel: string,
  self: string,
  changes: boolean,
  files: boolean,
) {
  const parsed = envelope.safeParse(payload)
  if (!parsed.success || parsed.data.channel !== channel) return
  const e = parsed.data
  const version = Number(e.event_ts ?? e.ts)
  if (!Number.isFinite(version)) return
  if (e.subtype === "message_deleted" && changes && e.deleted_ts) {
    return {
      id: "delete:" + e.deleted_ts,
      root: e.deleted_ts,
      reply: false,
      user: "",
      text: "",
      slack: { change: "delete", original: e.deleted_ts, version } satisfies SlackMetadata,
    }
  }
  const edit = e.subtype === "message_changed"
  if (edit && !changes) return
  const value = content.safeParse(edit ? e.message : payload)
  if (!value.success || value.data.user === self) return
  const msg = value.data
  const shared = files && !edit ? msg.files?.slice(0, 10).map((f) => f.id) : undefined
  if (!msg.text && !shared?.length && !edit) return
  const root = msg.thread_ts ?? msg.ts
  const slack: SlackMetadata = {
    original: msg.ts,
    version,
    ...(edit ? { change: "edit" } : {}),
    ...(shared?.length ? { files: shared } : {}),
  }
  return {
    id: edit ? "edit:" + msg.ts + ":" + (e.event_ts ?? e.ts) : msg.ts,
    root,
    reply: root !== msg.ts,
    user: msg.user,
    text: msg.text || "[Shared file]",
    slack,
  }
}

function fileHost(raw: string, path: string) {
  const url = new URL(raw)
  if (
    url.origin !== "https://files.slack.com" ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(path)
  )
    throw new Error("Unrecognized Slack file host")
  return url.href
}

async function bounded(stream: ReadableStream<Uint8Array>, size: number) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > fileLimit)
    throw new Error("Use a file of at most 10 MiB")
  const bytes = new Uint8Array(size)
  let offset = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if (part.value.length + offset > size) throw new Error("Unexpected file size")
      bytes.set(part.value, offset)
      offset += part.value.length
    }
  } finally {
    await reader.cancel()
  }
  if (offset !== size) throw new Error("Truncated file")
  return bytes
}

const fileInfo = z.object({
  id: fileId,
  name: z.string().min(1).max(200),
  size: z.number().int().min(1).max(fileLimit),
  mimetype: z.string().optional(),
  is_external: z.literal(false),
  mode: z.literal("hosted").optional(),
  url_private: z.string(),
  channels: z.string().array().optional(),
  groups: z.string().array().optional(),
  shares: z
    .object({
      private: z.record(z.string(), z.unknown()).optional(),
      public: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
})

export class SlackFiles {
  constructor(
    private readonly channel: string,
    private readonly token: string,
    private readonly request: Transport,
  ) {}
  private async call(method: string, body?: Record<string, unknown> | URLSearchParams) {
    const response = await this.request("https://slack.com/api/" + method, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + this.token,
        ...(body instanceof URLSearchParams ? {} : { "Content-Type": "application/json" }),
      },
      body: body instanceof URLSearchParams ? body : JSON.stringify(body),
    })
    if (!response.ok) throw new Error("Slack file API request failed")
    const result: unknown = await response.json()
    const { ok, error } = z.object({ ok: z.boolean(), error: z.string().optional() }).parse(result)
    if (!ok && !(method === "files.delete" && error === "file_not_found"))
      throw new Error("Slack file API rejected transfer")
    return result
  }
  async download(id: string) {
    const { file } = z.object({ file: fileInfo }).parse(await this.call("files.info?file=" + fileId.parse(id)))
    const shared =
      file.channels?.includes(this.channel) ||
      file.groups?.includes(this.channel) ||
      Object.hasOwn(file.shares?.private ?? {}, this.channel) ||
      Object.hasOwn(file.shares?.public ?? {}, this.channel)
    if (!shared || file.id !== id) throw new Error("File unavailable in mapped Slack channel")
    const response = await this.request(fileHost(file.url_private, "/files-pri/"), {
      headers: { Authorization: "Bearer " + this.token },
      redirect: "error",
      signal: AbortSignal.timeout(60000),
    })
    if (!response.ok || !response.body) throw new Error("Slack file download failed")
    return new File([await bounded(response.body, file.size)], file.name, { type: file.mimetype })
  }
  async upload(files: SharedFile[], get: (id: string) => Promise<ReadableStream<Uint8Array>>, thread: string) {
    const staged = []
    for (const file of files) {
      if (file.size > fileLimit) throw new Error("File exceeds 10 MiB")
      const bytes = await bounded(await get(file.id), file.size)
      const url = await this.call(
        "files.getUploadURLExternal",
        new URLSearchParams({ filename: file.name, length: String(file.size) }),
      )
      const target = z.object({ file_id: fileId, upload_url: z.string() }).parse(url)
      // Only the private download above receives credentials. The Slack upload URL is already authorized.
      const response = await this.request(fileHost(target.upload_url, "/upload/"), {
        method: "POST",
        body: bytes,
        headers: { "Content-Type": "application/octet-stream" },
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      })
      if (!response.ok) throw new Error("Slack upload failed")
      await response.body?.cancel()
      staged.push({ id: target.file_id, title: file.name })
    }
    if (staged.length)
      await this.call("files.completeUploadExternal", {
        files: staged,
        channel_id: this.channel,
        thread_ts: thread,
      })
    return staged.map((f) => f.id)
  }
  async remove(id: string) {
    await this.call("files.delete", { file: fileId.parse(id) })
  }
}
