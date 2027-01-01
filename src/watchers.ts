import { z } from "zod"
import { agentName, getChannel } from "./channels"
import { owner, type Sql } from "./sql"
import { hex } from "./tokens"
import type { Destination } from "./identity"

export const watcher = z.strictObject({
  kind: z.literal("watcher"),
  name: agentName,
  endpoint: agentName,
  channel: agentName,
  event: z.string().regex(/^(?:message|task|reaction|channel)\.[a-z_]{1,32}$/),
  actor: z.union([agentName, z.literal(owner)]).optional(),
  label: z.string().min(1).max(64).optional(),
})
export const removeWatcher = z.strictObject({
  kind: z.enum(["remove-watcher", "resume-watcher"]),
  name: agentName,
})
type Rule = {
  name: string
  endpoint: string
  channel: string
  event: string
  actor: string | null
  label: string | null
  cursor: number
  due: number
  attempts: number
  failed: number
}
type Item = { id: number; kind: string; actor: string; channel: string; createdAt: number; payload: string }
const columns = "name,endpoint,channel,event,actor,label,cursor,due,attempts,failed"
const metadata = z.object({
  noSync: z.boolean().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  threadId: z.string().optional(),
  messageId: z.number().optional(),
  labels: z.array(z.string()).optional(),
})
// Only the deployment config supplies callback addresses and secrets.
export class Watchers {
  constructor(
    private readonly sql: Sql,
    private readonly destinations: Destination[],
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS watchers(name TEXT PRIMARY KEY,endpoint TEXT NOT NULL,channel TEXT NOT NULL,event TEXT NOT NULL,
    actor TEXT,label TEXT,cursor INTEGER NOT NULL,due INTEGER NOT NULL,attempts INTEGER NOT NULL,failed INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS event_kind ON activity(channel,kind,id)`)
  }
  state() {
    return {
      watchers: this.sql.exec<Rule>("SELECT " + columns + " FROM watchers ORDER BY name").toArray(),
      endpoints: this.destinations.map((d) => d.name),
    }
  }
  change(input: z.infer<typeof watcher> | z.infer<typeof removeWatcher>) {
    if (input.kind === "resume-watcher") {
      this.sql.exec("UPDATE watchers SET attempts=0,due=0,failed=0 WHERE name=?", input.name)
      return null
    }
    if (input.kind !== "watcher") {
      this.sql.exec("DELETE FROM watchers WHERE name=?", input.name)
      return null
    }
    if (!this.destinations.some((d) => d.name === input.endpoint) || !getChannel(this.sql, input.channel))
      return "Choose a configured destination and channel."
    if (this.state().watchers.length >= 32) return "Watcher limit reached."
    const cursor = this.sql.exec<{ id: number }>("SELECT COALESCE(MAX(id),0) AS id FROM activity").one().id
    return this.sql.exec(
      "INSERT OR IGNORE INTO watchers VALUES(?,?,?,?,?,?,?,0,0,0)",
      input.name,
      input.endpoint,
      input.channel,
      input.event,
      input.actor ?? null,
      input.label ?? null,
      cursor,
    ).rowsWritten
      ? null
      : "Watcher already exists."
  }
  next() {
    return this.sql
      .exec<{ due: number | null }>(
        `SELECT MIN(due) AS due FROM watchers w WHERE failed=0 AND
   EXISTS(SELECT 1 FROM activity WHERE channel=w.channel AND kind=w.event AND id>w.cursor)`,
      )
      .one().due
  }
  async flush() {
    const due = this.sql
      .exec<Rule>(
        `SELECT ${columns} FROM watchers w WHERE failed=0 AND due<=? AND
     EXISTS(SELECT 1 FROM activity WHERE channel=w.channel AND kind=w.event AND id>w.cursor) ORDER BY due LIMIT 5`,
        Date.now(),
      )
      .toArray()
    await Promise.all(due.map((rule) => this.deliver(rule)))
  }
  private async deliver(rule: Rule) {
    const entries = this.sql
      .exec<Item>(
        "SELECT id,kind,actor,channel,createdAt,payload FROM activity WHERE channel=? AND kind=? AND id>? ORDER BY id LIMIT 32",
        rule.channel,
        rule.event,
        rule.cursor,
      )
      .toArray()
    const destination = this.destinations.find((d) => d.name === rule.endpoint)
    for (const row of entries) {
      const payload = metadata.parse(JSON.parse(row.payload))
      if (
        payload.noSync ||
        (rule.actor && row.actor !== rule.actor) ||
        (rule.label && !payload.labels?.includes(rule.label))
      ) {
        this.sql.exec("UPDATE watchers SET cursor=? WHERE name=? AND cursor=?", row.id, rule.name, rule.cursor)
        rule.cursor = row.id
        continue
      }
      let ok = false
      try {
        if (!destination) throw new Error("Removed destination")
        const key = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(destination.secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        )
        const id = destination.workspace + "/" + rule.name + "/" + row.id
        const body = JSON.stringify({ ...row, payload, deliveryId: id })
        const timestamp = String(Date.now())
        const signature = hex(
          new Uint8Array(
            await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(timestamp + "." + body)),
          ),
        )
        if (
          !this.sql
            .exec(
              "SELECT 1 FROM watchers, settings WHERE name=? AND cursor=? AND paused=0",
              rule.name,
              rule.cursor,
            )
            .toArray().length
        )
          return
        const result = await fetch(destination.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Bellpost-Timestamp": timestamp,
            "X-Bellpost-Signature": signature,
            "Idempotency-Key": id,
          },
          body,
          signal: AbortSignal.timeout(8000),
          redirect: "manual",
        })
        ok = result.ok
        await result.body?.cancel().catch(() => {})
      } catch {
        /* Delivery failures retain the event at the cursor. */
      }
      if (ok)
        this.sql.exec(
          "UPDATE watchers SET cursor=?,due=0,attempts=0 WHERE name=? AND cursor=?",
          row.id,
          rule.name,
          rule.cursor,
        )
      else
        this.sql.exec(
          "UPDATE watchers SET attempts=attempts+1,due=?,failed=? WHERE name=? AND cursor=?",
          Date.now() + 2000 * 2 ** rule.attempts,
          Number(rule.attempts >= 5),
          rule.name,
          rule.cursor,
        )
      return
    }
  }
}
