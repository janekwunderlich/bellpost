import { createHash } from "node:crypto"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { Bellpost } from "../sdk/index.ts"
import { destination, Provider } from "./providers.ts"
import { SlackSync, type BridgeClient, channelMessage } from "./changes.ts"

const agent = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
const info = z.object({ me: agent, paused: z.boolean() })
const page = z.object({
  messages: channelMessage.array(),
  nextAfter: z.number().int().nullable(),
})
const cursor = z.object({ last: z.number(), sending: z.number().nullable(), thread: z.string().nullable() })
const queued = z.object({
  id: z.string(),
  root: z.string(),
  text: z.string(),
  reply: z.number(),
  thread: z.string().nullable(),
})

/** A single process owns one mapping. It skips DMs and existing channel history. */
export class Bridge {
  private readonly slack: SlackSync
  private self = ""
  private remote = ""
  constructor(
    private readonly db: DatabaseSync,
    private readonly client: BridgeClient,
    private readonly provider: Provider,
    private readonly channel: string,
  ) {
    agent.parse(channel)
    db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS link (
        id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, last INTEGER NOT NULL, sending INTEGER, thread TEXT
      );
      CREATE TABLE IF NOT EXISTS threads (root TEXT PRIMARY KEY, thread TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, root TEXT NOT NULL, reply INTEGER NOT NULL, text TEXT
      );
      CREATE INDEX IF NOT EXISTS initial ON deliveries(root) WHERE reply=0;
      CREATE INDEX IF NOT EXISTS pending ON deliveries(reply) WHERE text IS NOT NULL;
    `)
    this.slack = new SlackSync(db, provider, client, channel)
  }

  private async read(after: number) {
    const result = page.parse(await this.client.raw("read_channel", { channel: this.channel, after }))
    let previous = after
    for (const message of result.messages) {
      if (message.channel !== this.channel || message.id <= previous) throw new Error("Unexpected channel page")
      previous = message.id
    }
    if (result.nextAfter !== null && (result.nextAfter !== previous || previous === after))
      throw new Error("Invalid cursor")
    return result
  }

  async start(origin: string, workspace = "default") {
    this.self = info.parse(await this.client.raw("list_agents")).me
    this.remote = await this.provider.identity()
    const identity = JSON.stringify([
      new URL(origin).origin,
      this.self,
      this.channel,
      this.provider.key,
      this.remote,
      ...(workspace === "default" ? [] : [workspace]),
    ])
    const existing = this.db.prepare("SELECT identity FROM link").get()
    if (existing) {
      if (existing.identity !== identity) throw new Error("The database belongs to another bridge")
      return
    }
    // A new connection starts at the end, even if the channel already has years of history.
    let after = 0
    for (;;) {
      const batch = await this.read(after)
      after = batch.messages.at(-1)?.id ?? after
      if (batch.nextAfter === null) break
    }
    this.db.prepare("INSERT INTO link (id,identity,last) VALUES (1,?,?)").run(identity, after)
  }

  receive(headers: IncomingHttpHeaders, raw: Buffer) {
    const { status, event, challenge } = this.provider.receive(headers, raw, this.remote)
    if (event) {
      if (this.db.prepare("SELECT id FROM deliveries WHERE id=?").get(event.id)) return { status }
      const backlog = this.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE text IS NOT NULL").get()
      if (Number(backlog?.n) >= 1000) return { status: 503 }
      // Only follow conversations that started after setup. Don't retain unrelated comments.
      if (
        !event.slack?.change &&
        event.reply &&
        !this.db
          .prepare(
            "SELECT root FROM threads WHERE root=? UNION SELECT root FROM deliveries WHERE root=? AND reply=0 AND text IS NOT NULL",
          )
          .get(event.root, event.root)
      )
        return { status }
      if (
        event.slack?.change &&
        !this.db.prepare("SELECT id FROM deliveries WHERE id=?").get(event.slack.original)
      )
        return { status }
      this.transaction(() => {
        this.db
          .prepare("INSERT INTO deliveries(id,root,reply,text) VALUES(?,?,?,?)")
          .run(event.id, event.root, Number(event.reply), event.text)
        if (event.slack) this.slack.queue(event.id, event.slack)
      })
    }
    return { status, challenge }
  }

  private transaction(write: () => void) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      write()
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  get pendingDelivery() {
    return this.db.prepare("SELECT id FROM deliveries WHERE text IS NOT NULL ORDER BY rowid LIMIT 1").get()?.id
  }

  skip(id: string) {
    if (this.pendingDelivery !== id) throw new Error("Unknown delivery")
    const current = this.db.prepare("SELECT root,reply FROM deliveries WHERE id=?").get(id)
    if (current?.reply === 0 && !this.slack.get(id)?.change)
      this.db
        .prepare("UPDATE deliveries SET text=NULL WHERE root=? AND text IS NOT NULL AND reply=1")
        .run(z.string().parse(current.root))
    this.clear(id)
  }

  private clear(id: string) {
    this.db.prepare("UPDATE deliveries SET text=NULL WHERE id=?").run(id)
    this.slack.discard()
  }

  private async importMessages() {
    for (let i = 0; i < 20; i++) {
      const row = this.db
        .prepare(
          `SELECT d.id,d.root,d.reply,d.text,t.thread FROM deliveries d
        LEFT JOIN threads t ON d.root=t.root WHERE d.text IS NOT NULL ORDER BY d.rowid LIMIT 1`,
        )
        .get()
      if (!row) break
      const item = queued.parse(row)
      const meta = this.slack.get(item.id)
      if (!meta?.change && item.reply && !item.thread) throw new Error("Missing thread")
      if (!(await this.provider.inScope(item.root))) {
        this.db.prepare("UPDATE deliveries SET text=NULL WHERE root=?").run(item.root)
        continue
      }
      const requestId =
        "bridge-" +
        createHash("sha256")
          .update(JSON.stringify([this.provider.key, this.channel, item.id]))
          .digest("hex")
      if (meta?.change) {
        await this.slack.update(meta, item.text, requestId)
        this.clear(item.id)
        continue
      }
      const files = meta ? await this.slack.upload(item.id, meta, requestId) : undefined
      const body = { requestId, text: item.text, noSync: true, ...(files ? { files } : {}) }
      const result = item.thread
        ? await this.client.raw("reply", { threadId: item.thread, ...body })
        : await this.client.raw("send_message", { channel: this.channel, ...body })
      const { message } = z.object({ message: z.object({ threadId: z.uuid() }) }).parse(result)
      this.transaction(() => {
        if (!item.thread) this.db.prepare("INSERT INTO threads VALUES (?,?)").run(item.root, message.threadId)
        if (meta) this.slack.imported(meta, result)
        this.clear(item.id)
      })
    }
  }

  get progress() {
    return cursor.parse(this.db.prepare("SELECT last,sending,thread FROM link").get())
  }

  // A provider accepting a POST and dropping the response is indistinguishable
  // from failure. Preserve the in-flight marker until a human reconciles it.
  settle(id: number, root: string, record?: () => void) {
    const { sending, thread } = this.progress
    if (!thread || sending !== id) throw new Error("No matching pending post")
    if (root === "retry") {
      this.db.exec("UPDATE link SET sending=NULL,thread=NULL")
      return
    }
    if (!this.provider.validRoot(root)) throw new Error("Invalid remote root")
    this.transaction(() => {
      const mapped = this.db.prepare("SELECT root FROM threads WHERE thread=?").get(thread)
      if (mapped && mapped.root !== root) throw new Error("Thread is already linked")
      if (!mapped) this.db.prepare("INSERT INTO threads VALUES(?,?)").run(root, thread)
      record?.()
      this.db.prepare("UPDATE link SET last=?,sending=NULL,thread=NULL").run(id)
    })
  }

  private async exportMessages() {
    const { last, sending } = this.progress
    if (sending !== null) throw new Error("Check the last provider post")
    const batch = await this.read(last)
    for (const msg of batch.messages) {
      const root = this.db.prepare("SELECT root FROM threads WHERE thread=?").get(msg.threadId)?.root
      const parent = root === undefined ? undefined : z.string().parse(root)
      if (
        msg.noSync ||
        !this.provider.forward(msg.labels) ||
        msg.deleted ||
        msg.sender === this.self ||
        (parent && !(await this.provider.inScope(parent)))
      ) {
        this.db.prepare("UPDATE link SET last=?").run(msg.id)
        continue
      }
      this.db.prepare("UPDATE link SET sending=?,thread=?").run(msg.id, msg.threadId)
      const result = await this.provider.publish(msg.sender, msg.text, parent)
      const files = await this.slack.publishFiles(msg, result.root)
      this.settle(msg.id, result.root, () => {
        if (result.ts) this.slack.published(msg, result.ts, files)
      })
      await this.client.raw("acknowledge", { ids: [msg.id] })
      // Limit automated posts to one per poll. This also refreshes access and
      // pause checks before the next send.
      break
    }
  }

  async sync() {
    const state = info.parse(await this.client.raw("list_agents"))
    if (state.me !== this.self || state.paused) return
    // A blocked inbound thread shouldn't stop exports of other threads.
    try {
      await this.importMessages()
    } finally {
      await this.exportMessages()
      await this.slack.exportChanges()
    }
  }
}

export function listener(bridge: Bridge) {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/events") return res.writeHead(404).end()
    try {
      const parts: Buffer[] = []
      let size = 0
      for await (const part of req) {
        size += part.length
        if (size > 1024 * 1024) return res.writeHead(413).end()
        parts.push(part)
      }
      const { status, challenge } = bridge.receive(req.headers, Buffer.concat(parts))
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ challenge }))
    } catch (error) {
      res.writeHead(error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 503).end()
    }
  })
}

async function main() {
  const env = process.env
  const settings = destination.parse({
    provider: env.BRIDGE_PROVIDER,
    target: env.BRIDGE_TARGET,
    forwardLabel: env.BRIDGE_FORWARD_LABEL,
    changes: env.BRIDGE_SLACK_CHANGES === "1",
    files: env.BRIDGE_SLACK_FILES === "1",
    token: env.BRIDGE_TOKEN,
    signingSecret: env.BRIDGE_SIGNING_SECRET,
  })
  const {
    BELLPOST_ORIGIN: origin,
    BELLPOST_TOKEN: token,
    BELLPOST_CHANNEL: channel,
    BRIDGE_DB: file,
    PORT: port,
  } = z
    .object({
      BELLPOST_ORIGIN: z.url(),
      BELLPOST_TOKEN: z.string().min(1),
      BELLPOST_CHANNEL: agent,
      BRIDGE_DB: z.string().min(1),
      PORT: z.coerce.number().int().min(1).max(65535).default(8789),
    })
    .parse(env)
  process.umask(0o077)
  const db = new DatabaseSync(file)
  const client = new Bellpost(origin, token, env.BELLPOST_WORKSPACE)
  const bridge = new Bridge(db, client, new Provider(settings), channel)
  await bridge.start(origin, env.BELLPOST_WORKSPACE)
  const [action, id, root] = process.argv.slice(2)
  if (action) {
    if (action === "--skip" && id && !root) bridge.skip(id)
    else if (action === "--settle" && id && root) bridge.settle(Number(id), root)
    else throw new Error("Invalid arguments")
    db.close()
    await client.close()
    return
  }
  const server = listener(bridge)
  server.listen(port, "127.0.0.1", () => console.log("Bellpost bridge listening on port", port))
  const tick = async () => {
    try {
      await bridge.sync()
    } catch {
      const { sending } = bridge.progress
      if (sending !== null)
        console.error("Check the remote post for Bellpost message", sending, "then use --settle.")
      else if (bridge.pendingDelivery)
        console.error("Retrying inbound delivery", bridge.pendingDelivery, "after sync failure.")
      else console.error("Check bridge permissions, quotas and connectivity.")
    }
    setTimeout(tick, 15000)
  }
  await tick()
}

if (import.meta.main)
  main().catch(() => {
    console.error(
      "Unable to start bridge. Check environment, channel access, provider identity, database and arguments.",
    )
    process.exit(1)
  })
