// Webhooks are hints. Only the authenticated inbox contains message text.
import { z } from "zod"

export const eventsCapability = {}
const newMessage = {
  name: "new_message",
  description: "A message arrived in your Bellpost inbox. Use read_inbox to retrieve messages.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { messageId: { type: "integer" }, threadId: { type: "string" } },
    required: ["messageId", "threadId"],
    additionalProperties: false,
  },
}

const parameters = z.object({
  name: z.literal("new_message"),
  arguments: z.strictObject({}).optional(),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().max(2048),
    secret: z.string().optional(),
  }),
  ttlMs: z.number().int().positive().nullish(),
  cursor: z.null().optional(),
})

export class CallbackError extends Error {
  readonly reason: "challenge_failed" | "timeout"
  constructor(reason: CallbackError["reason"]) {
    super("Could not verify the MCP Events callback.")
    this.reason = reason
  }
}

type Channel = "dot" | "grok"
type Route = {
  agent: string
  kind: Channel
  url: string
  secret: string
  subscription: string
  expires: number | null
  verified: number
  previous: string | null
  grace: number | null
}
type Pending = Route & { id: string; body: string; attempts: number }

const encoder = new TextEncoder()
const week = 7 * 86400_000
const fiveMinutes = 300_000

function matches(left: string, right: string) {
  const a = encoder.encode(left)
  const b = encoder.encode(right)
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b)
}

// Keep global_fetch_strictly_public enabled in the Worker, and never follow redirects.
// Grok Bot routines currently use Cursor's automation endpoint.
function endpoint(kind: Channel, value: string) {
  const url = URL.canParse(value) && value.length <= 2048 ? new URL(value) : null
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS callback without credentials, fragment or custom port.")
  }
  if (kind === "grok") {
    if (
      url.hostname !== "api2.cursor.sh" ||
      !/^\/automations\/webhook\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)
    ) {
      throw new Error("Use the Routine POST URL at https://api2.cursor.sh/automations/webhook/…")
    }
  } else if (!/(^|\.)(openai|chatgpt)\.com$/.test(url.hostname)) {
    throw new Error("Only OpenAI and ChatGPT event callbacks are supported.")
  }
  return url.href
}

function keyBytes(secret: string) {
  if (/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(secret)) {
    const encoded = secret.slice(6)
    try {
      const decoded = atob(encoded)
      if (decoded.length >= 24 && decoded.length <= 64 && btoa(decoded) === encoded) {
        return Uint8Array.from(decoded, (char) => char.charCodeAt(0))
      }
    } catch {
      /* Invalid base64. */
    }
  }
  throw new Error("A whsec_ signing key with 24 to 64 bytes is required.")
}

async function signedHeaders(subscription: string, id: string, body: string, secrets: string[]) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const bytes = encoder.encode(`${id}.${timestamp}.${body}`)
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )
      const mac = await crypto.subtle.sign("HMAC", key, bytes)
      return "v1," + btoa(String.fromCharCode(...new Uint8Array(mac)))
    }),
  )
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
    "X-MCP-Subscription-Id": subscription,
  }
}

function post(kind: Channel, url: string, headers: Record<string, string>, body: string) {
  return fetch(endpoint(kind, url), {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { ...headers, "Content-Type": "application/json" },
    body,
  })
}

async function verify(url: string, subscription: string, secret: string) {
  const challenge = crypto.randomUUID()
  const body = JSON.stringify({ type: "verification", challenge })
  const headers = await signedHeaders(subscription, crypto.randomUUID(), body, [secret])
  try {
    const response = await post("dot", url, headers, body)
    if (response.ok && response.body) {
      const decoder = new TextDecoder()
      let json = ""
      for await (const chunk of response.body) {
        if (json.length + chunk.byteLength > 4096) throw new CallbackError("challenge_failed")
        json += decoder.decode(chunk, { stream: true })
      }
      const echo = z.object({ challenge: z.string() }).parse(JSON.parse(json + decoder.decode()))
      if (matches(echo.challenge, challenge)) return
    } else {
      await response.body?.cancel()
    }
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new CallbackError("timeout")
  }
  throw new CallbackError("challenge_failed")
}

export class Wake {
  private readonly sql: SqlStorage
  // Only in-flight challenges live in memory. A replacement or revocation invalidates them.
  private readonly verifying = new Map<string, string>()

  constructor(sql: SqlStorage) {
    this.sql = sql
    sql.exec(`
      CREATE TABLE IF NOT EXISTS wake_routes (
        agent TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
        subscription TEXT NOT NULL DEFAULT '', expires INTEGER, verified INTEGER NOT NULL DEFAULT 0,
        previous TEXT, grace INTEGER, PRIMARY KEY(agent, kind)
      );
      CREATE TABLE IF NOT EXISTS wake_outbox (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
        due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (agent, kind) REFERENCES wake_routes(agent, kind) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS wake_due ON wake_outbox(due);
      CREATE INDEX IF NOT EXISTS wake_target ON wake_outbox(agent, kind);
    `)
  }

  clear(name: string) {
    this.verifying.delete(name)
    this.sql.exec("DELETE FROM wake_routes WHERE agent = ?", name)
  }

  pruneThread(threadId: string, members: string[]) {
    this.sql.exec(
      "DELETE FROM wake_outbox WHERE json_extract(body,'$.data.threadId')=? AND agent NOT IN (SELECT value FROM json_each(?))",
      threadId,
      JSON.stringify(members),
    )
  }
  prune(channel: string) {
    this.sql.exec(
      `DELETE FROM wake_outbox WHERE json_extract(body,'$.data.threadId') IN (
      SELECT threadId FROM channel_threads WHERE channel=?
    ) AND agent NOT IN (SELECT value FROM channels, json_each(channels.members) WHERE name=?) AND EXISTS (
      SELECT 1 FROM channels WHERE name=? AND private=1)`,
      channel,
      channel,
      channel,
    )
  }
  pause() {
    this.sql.exec("DELETE FROM wake_outbox")
  }

  private channels(name: string, now: number) {
    return this.sql
      .exec<{ kind: Channel }>(
        "SELECT kind FROM wake_routes WHERE agent = ? AND (expires IS NULL OR expires > ?)",
        name,
        now,
      )
      .toArray()
      .map((row) => row.kind)
  }

  status(name: string) {
    const kinds = this.channels(name, Date.now())
    return { webhook: kinds.includes("grok"), subscribed: kinds.includes("dot") }
  }

  hook(name: string, url: string, key: string) {
    if (url || key) {
      url = endpoint("grok", url)
      if (!/^[!-~]{1,1024}$/.test(key)) throw new Error("Enter only the Routine webhook key.")
    }
    this.sql.exec("DELETE FROM wake_routes WHERE agent = ? AND kind = 'grok'", name)
    if (url) {
      this.sql.exec("INSERT INTO wake_routes(agent,kind,url,secret) VALUES (?,'grok',?,?)", name, url, key)
    }
  }

  async events(name: string, method: string, params: unknown, valid: () => boolean) {
    if (!valid()) throw new Error("Access revoked.")
    if (method === "events/list") return { events: [newMessage] }
    const parsed = parameters.safeParse(params)
    if (!parsed.success) throw new Error("Invalid new_message webhook parameters.")
    const { delivery, ttlMs } = parsed.data
    const url = endpoint("dot", delivery.url)
    if (method === "events/unsubscribe") {
      this.verifying.delete(name)
      this.sql.exec("DELETE FROM wake_routes WHERE agent = ? AND kind = 'dot' AND url = ?", name, url)
      return {}
    }
    if (method !== "events/subscribe") throw new Error("Unknown event method.")
    const secret = delivery.secret ?? ""
    keyBytes(secret)
    const nonce = crypto.randomUUID()
    this.verifying.set(name, nonce)
    try {
      const current = this.sql
        .exec<Route>(
          "SELECT * FROM wake_routes WHERE agent = ? AND kind = 'dot' AND url = ? AND expires > ?",
          name,
          url,
          Date.now(),
        )
        .toArray()[0]
      const identity = JSON.stringify([name, url, newMessage.name, {}])
      const digest = await crypto.subtle.digest("SHA-256", encoder.encode(identity))
      const id = "sub_" + Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("")
      const check = () => {
        if (!valid() || this.verifying.get(name) !== nonce)
          throw new Error("Access revoked or subscription superseded.")
      }
      check()
      const rotating = current && !matches(current.secret, secret)
      const cached = current && !rotating && current.verified > Date.now() - fiveMinutes
      if (!cached) await verify(url, id, secret)
      check()
      const now = Date.now()
      const expires = now + Math.min(ttlMs ?? week, week)
      // Replace a different callback together with its pending notifications.
      if (!current) this.sql.exec("DELETE FROM wake_routes WHERE agent = ? AND kind = 'dot'", name)
      this.sql.exec(
        `
        INSERT INTO wake_routes(agent,kind,url,secret,subscription,expires,verified,previous,grace)
        VALUES (?,'dot',?,?,?,?,?,?,?)
        ON CONFLICT(agent,kind) DO UPDATE SET secret=excluded.secret, expires=excluded.expires,
          verified=excluded.verified, previous=excluded.previous, grace=excluded.grace
      `,
        name,
        url,
        secret,
        id,
        expires,
        cached ? current.verified : now,
        rotating ? current.secret : (current?.previous ?? null),
        rotating ? now + fiveMinutes : (current?.grace ?? null),
      )
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false }
    } finally {
      if (this.verifying.get(name) === nonce) this.verifying.delete(name)
    }
  }

  // Called inside the same SQLite transaction as the recipient's inbox write.
  enqueue(agent: string, messageId: number, threadId: string) {
    const now = Date.now()
    for (const kind of this.channels(agent, now)) {
      const eventId = crypto.randomUUID()
      const body = JSON.stringify({
        eventId,
        name: newMessage.name,
        timestamp: new Date(now).toISOString(),
        data: { messageId, threadId },
        cursor: null,
      })
      this.sql.exec(
        "INSERT INTO wake_outbox(id,agent,kind,body,due) VALUES (?,?,?,?,?)",
        eventId,
        agent,
        kind,
        body,
        now,
      )
    }
  }

  next(): number | null {
    return this.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM wake_outbox").one().due
  }

  async flush() {
    const now = Date.now()
    this.sql.exec("DELETE FROM wake_routes WHERE expires <= ?", now)
    this.sql.exec("UPDATE wake_routes SET previous = NULL, grace = NULL WHERE grace <= ?", now)
    const batch = this.sql
      .exec<Pending>(
        `
      SELECT * FROM wake_outbox JOIN wake_routes USING(agent, kind) WHERE due <= ? ORDER BY due LIMIT 4
    `,
        now,
      )
      .toArray()
    await Promise.all(batch.map((item) => this.deliver(item)))
  }

  private async deliver(item: Pending) {
    const { id, agent, kind, url, secret, body, attempts } = item
    let retry = false
    try {
      const keys = item.previous && item.grace && item.grace > Date.now() ? [secret, item.previous] : [secret]
      const headers =
        kind === "dot"
          ? await signedHeaders(item.subscription, id, body, keys)
          : { Authorization: `Bearer ${secret}` }
      // A pause, expiration or revocation may have happened while signing.
      if (
        !this.sql
          .exec(
            `
        SELECT 1 FROM wake_outbox JOIN wake_routes USING(agent,kind)
        WHERE id = ? AND (expires IS NULL OR expires > ?)
      `,
            id,
            Date.now(),
          )
          .toArray().length
      )
        return
      const response = await post(kind, url, headers, body)
      if (response.status === 410 && kind === "dot") {
        this.sql.exec(
          `
          DELETE FROM wake_routes WHERE agent=? AND kind=? AND url=? AND verified=?
            AND EXISTS (SELECT 1 FROM wake_outbox WHERE id=?)
        `,
          agent,
          kind,
          url,
          item.verified,
          id,
        )
      }
      retry = [408, 425, 429].includes(response.status) || response.status >= 500
      // A broken response body does not invalidate the response status.
      await response.body?.cancel().catch(() => {})
    } catch {
      // Never log provider URLs, secrets or bodies. Missed hints can be recovered via read_inbox.
      retry = true
    }
    if (retry && attempts < 4) {
      this.sql.exec(
        "UPDATE wake_outbox SET attempts=attempts+1, due=? WHERE id=?",
        Date.now() + 5_000 * 2 ** attempts,
        id,
      )
    } else {
      this.sql.exec("DELETE FROM wake_outbox WHERE id=?", id)
    }
  }
}
