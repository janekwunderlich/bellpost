import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { Provider } from "./providers.ts"
import type { SlackMetadata } from "./slack.ts"

export interface BridgeClient {
  raw(tool: string, args?: Record<string, unknown>): Promise<unknown>
  upload?(file: File, requestId?: string): Promise<{ id: string }>
  download?(id: string): Promise<ReadableStream<Uint8Array>>
}

export const channelMessage = z.object({
  id: z.number().int().positive(),
  sender: z.string(),
  threadId: z.uuid(),
  channel: z.string(),
  text: z.string(),
  revision: z.number().int().positive().default(1),
  noSync: z.boolean().optional(),
  labels: z.array(z.string()).optional(),
  deleted: z.boolean().optional(),
  files: z
    .array(z.object({ id: z.uuid(), name: z.string(), size: z.number().int().positive() }))
    .max(10)
    .optional(),
})
type Message = z.infer<typeof channelMessage>
const queued = z.object({
  original: z.string(),
  version: z.number(),
  change: z.enum(["edit", "delete"]).optional(),
  files: z.array(z.string()).optional(),
  staged: z.array(z.uuid()).default([]),
})
type Pending = z.infer<typeof queued>
const changed = z.object({ message: z.object({ id: z.number(), revision: z.number() }) })
const activity = z.object({
  events: z.array(
    z.object({ id: z.number(), kind: z.string(), payload: z.object({ id: z.unknown().optional() }) }),
  ),
})

/** A change can only travel from the original to its own recorded copy. */
export class SlackSync {
  constructor(
    private readonly db: DatabaseSync,
    private readonly provider: Provider,
    private readonly client: BridgeClient,
    private readonly channel: string,
  ) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS slack_pending(id TEXT PRIMARY KEY, details TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS slack_inbound(remote TEXT PRIMARY KEY, local INTEGER UNIQUE, revision INTEGER NOT NULL, version REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS slack_outbound(local INTEGER PRIMARY KEY, remote TEXT UNIQUE, revision INTEGER NOT NULL, files TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS slack_cursor(id INTEGER PRIMARY KEY CHECK(id=1),last INTEGER NOT NULL);
    INSERT OR IGNORE INTO slack_cursor VALUES(1,0);
   `)
  }
  queue(id: string, meta: SlackMetadata) {
    this.db.prepare("INSERT INTO slack_pending VALUES (?,?)").run(id, JSON.stringify(meta))
  }
  get(id: string) {
    const row = this.db.prepare("SELECT details FROM slack_pending WHERE id=?").get(id)
    if (row) return queued.parse(JSON.parse(z.string().parse(row.details)))
  }
  discard() {
    this.db.exec("DELETE FROM slack_pending WHERE id NOT IN (SELECT id FROM deliveries WHERE text IS NOT NULL)")
  }
  async update(meta: Pending, text: string, requestId: string) {
    if (!this.provider.changes) throw new Error("Pending Slack change is disabled")
    const row = this.db
      .prepare("SELECT local,revision,version FROM slack_inbound WHERE remote=?")
      .get(meta.original)
    if (!row || Number(row.version) >= meta.version) return
    const key = { messageId: Number(row.local), revision: Number(row.revision), requestId }
    const result =
      meta.change === "delete"
        ? await this.client.raw("delete_message", key)
        : await this.client.raw("edit_message", { ...key, text })
    const { message } = changed.parse(result)
    if (message.id !== key.messageId) throw new Error("Unexpected message")
    this.db
      .prepare("UPDATE slack_inbound SET version=?,revision=? WHERE remote=?")
      .run(meta.version, message.revision, meta.original)
  }
  async upload(id: string, meta: Pending, requestId: string) {
    const storage = this.provider.files
    if (!meta.files?.length) return
    if (!storage || !this.client.upload) throw new Error("Pending file transfer is disabled")
    for (const file of meta.files.slice(meta.staged.length)) {
      const uploaded = await this.client.upload(
        await storage.download(file),
        requestId + "-" + meta.staged.length,
      )
      meta.staged.push(z.uuid().parse(uploaded.id))
      this.db.prepare("UPDATE slack_pending SET details=? WHERE id=?").run(JSON.stringify(meta), id)
    }
    return meta.staged
  }
  imported(meta: Pending, result: unknown) {
    if (!this.provider.changes) return
    const { message } = changed.parse(result)
    this.db
      .prepare("INSERT INTO slack_inbound VALUES(?,?,?,?)")
      .run(meta.original, message.id, message.revision, meta.version)
  }
  async publishFiles(msg: Message, root: string) {
    const storage = this.provider.files
    const client = this.client
    if (!storage || !msg.files?.length) return []
    if (!client.download) throw new Error("File downloads unavailable")
    return storage.upload(msg.files, client.download.bind(client), root)
  }
  published(msg: Message, ts: string, files: string[]) {
    if (!this.provider.changes) return
    this.db
      .prepare("INSERT INTO slack_outbound VALUES(?,?,?,?)")
      .run(msg.id, ts, msg.revision, JSON.stringify(files))
  }
  private async exportChange(id: number) {
    const row = this.db.prepare("SELECT remote,revision,files FROM slack_outbound WHERE local=?").get(id)
    if (!row) return
    const result = await this.client.raw("search_messages", { id, channel: this.channel, includeDeleted: true })
    const [msg] = z.object({ messages: channelMessage.array() }).parse(result).messages
    if (
      !msg ||
      msg.id !== id ||
      msg.channel !== this.channel ||
      msg.noSync ||
      (!msg.deleted && !this.provider.forward(msg.labels)) ||
      msg.revision <= Number(row.revision)
    )
      return
    const files = z.array(z.string()).parse(JSON.parse(z.string().parse(row.files)))
    await this.provider.changeSlack(z.string().parse(row.remote), msg.sender, msg.text, !!msg.deleted, files)
    this.db.prepare("UPDATE slack_outbound SET revision=? WHERE local=?").run(msg.revision, id)
  }
  async exportChanges() {
    if (!this.provider.changes) return
    const after = Number(this.db.prepare("SELECT last FROM slack_cursor").get()?.last)
    const { events } = activity.parse(await this.client.raw("read_events", { channel: this.channel, after }))
    for (const event of events) {
      if (event.kind === "message.edited" || event.kind === "message.deleted")
        await this.exportChange(z.number().int().positive().parse(event.payload.id))
      this.db.prepare("UPDATE slack_cursor SET last=?").run(event.id)
    }
  }
}
