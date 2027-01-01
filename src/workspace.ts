import { Effect, Result } from "effect"
import { z } from "zod"
import { type Delivery, dispatch, messageCommands, reply, send } from "./messages"
import { channels, channelInput, canPerform, contacts, saveChannel } from "./channels"
import { events, readEvents, record, presence, setPresence } from "./activity"
import { schemas, registerSchema, register, validData } from "./structured"
import { Tasks, taskCommands } from "./tasks"
import { owner, workspaceTables, type Sql } from "./sql"

import { mailTables, pruneSubscriptions } from "./inbox"
import { once, requestId } from "./retries"
export const schedule = z.strictObject({
  op: z.literal("schedule_message"),
  requestId,
  whenAt: z.number().int().positive().describe("Unix time in milliseconds."),
  message: z.union([send, reply]),
  ifNoReply: z.boolean().optional(),
})
const schedules = z.strictObject({ op: z.literal("list_scheduled") })
const cancel = z.strictObject({ op: z.literal("cancel_scheduled"), requestId, id: z.uuid() })
const extra = [
  z.strictObject({ op: z.literal("list_channels") }),
  z.strictObject({ op: z.literal("list_schemas") }),
  z.strictObject({ op: z.literal("list_presence") }),
  readEvents,
  setPresence,
  schedule,
  schedules,
  cancel,
] as const
export const agentCommands = [...messageCommands, ...taskCommands, ...extra] as const
export const agentCommand = z.discriminatedUnion("op", agentCommands)
export const workCommand = z.discriminatedUnion("op", [...agentCommands, channelInput, registerSchema])
export type Work = z.infer<typeof workCommand>
type Pending = {
  id: string
  actor: string
  command: string
  whenAt: number
  status: string
  reason: string | null
}

export class Workspace {
  readonly tasks: Tasks
  constructor(
    private readonly sql: Sql,
    private readonly delivery: Delivery,
  ) {
    workspaceTables(sql)
    mailTables(sql)
    this.tasks = new Tasks(sql, delivery)
  }
  get paused() {
    return !!this.sql.exec<{ paused: number }>("SELECT paused FROM settings WHERE id=1").one().paused
  }
  revoke(actor: string) {
    this.tasks.revoke(actor)
    this.sql.exec("DELETE FROM presence WHERE agent=?", actor)
    this.sql.exec(
      "UPDATE schedules SET status='cancelled',reason='Credentials revoked' WHERE actor=? AND status='pending'",
      actor,
    )
  }
  run(actor: string, input: Work): Record<string, unknown> {
    const sql = this.sql
    if (actor !== owner) {
      if (!contacts(sql).includes(actor)) return { error: "Access revoked." }
      sql.exec(
        "UPDATE agents SET lastSeen=? WHERE name=? AND (lastSeen IS NULL OR lastSeen<?)",
        Date.now(),
        actor,
        Date.now() - 30000,
      )
    }
    if ("requestId" in input && input.requestId)
      return once(sql, this.tasks, actor, input, () => this.dispatch(actor, input))
    return this.dispatch(actor, input)
  }
  private dispatch(actor: string, input: Work): Record<string, unknown> {
    const sql = this.sql
    switch (input.op) {
      case "channel": {
        if (actor !== owner) return { error: "Owner access required." }
        const result = saveChannel(sql, input)
        if (!result.error) {
          pruneSubscriptions(sql, input.name)
          this.tasks.expire()
          // A former writer must not learn whether someone replied after losing access.
          const permitted = contacts(sql).filter((a) => canPerform(sql, a, input.name, "post"))
          sql.exec(
            `UPDATE schedules SET status='cancelled', reason='Channel access changed'
             WHERE status='pending' AND actor!='@owner' AND actor NOT IN (SELECT value FROM json_each(?))
             AND (json_extract(command,'$.input.message.channel')=? OR
               json_extract(command,'$.input.message.threadId') IN
                (SELECT threadId FROM channel_threads WHERE channel=?))`,
            JSON.stringify(permitted),
            input.name,
            input.name,
          )
          record(sql, "channel.changed", actor, [], { name: input.name }, input.name)
        }
        return result
      }
      case "list_channels":
        return { channels: channels(sql, actor) }
      case "list_schemas":
        return { schemas: schemas(sql) }
      case "register_schema":
        return actor === owner ? register(sql, input) : { error: "Owner access required." }
      case "read_events":
        return events(sql, actor, input)
      case "list_presence": {
        const enabled = contacts(sql)
        return { agents: presence(sql).filter((a) => enabled.includes(a.name)) }
      }
      case "set_presence": {
        if (actor === owner) return { error: "Choose an agent identity." }
        sql.exec(
          "INSERT OR REPLACE INTO presence VALUES (?,?,?,?)",
          actor,
          input.presence,
          input.statusText ?? null,
          Date.now() + (input.ttlSeconds ?? 300) * 1000,
        )
        return { ok: true }
      }
      case "list_tasks":
      case "create_task":
      case "create_tasks":
      case "claim_task":
      case "update_task":
        if (this.paused && actor !== owner && input.op !== "list_tasks")
          return { error: "The owner has paused delivery." }
        return this.tasks.run(actor, input)
      case "schedule_message": {
        if (this.paused) return { error: "The owner has paused delivery." }
        const { whenAt, message } = input
        if (whenAt <= Date.now() || whenAt > Date.now() + 90 * 86400000)
          return { error: "Choose a future time within 90 days." }
        if (message.files?.length) return { error: "Send attachments immediately." }
        if (!validData(sql, message.schema, message.data))
          return { error: "Message data must match a registered schema." }
        if ("threadId" in message) {
          const result = this.run(actor, { op: "thread", threadId: message.threadId })
          if (result.error) return result
          const channel = sql
            .exec<{ channel: string }>("SELECT channel FROM channel_threads WHERE threadId=?", message.threadId)
            .toArray()[0]?.channel
          if (channel && !canPerform(sql, actor, channel, "post")) return { error: "Channel is read only." }
        } else if (
          input.ifNoReply ||
          (message.to && new Set(message.to).size !== message.to.length) ||
          !!message.channel === !!message.to ||
          (message.channel && !canPerform(sql, actor, message.channel, "post")) ||
          message.to?.some((a) => a === actor || (a !== owner && !contacts(sql).includes(a)))
        )
          return { error: "Invalid schedule destination or condition." }
        if (
          sql.exec("SELECT id FROM schedules WHERE actor=? AND status='pending'", actor).toArray().length >= 50
        )
          return { error: "At most 50 pending schedules per identity." }
        const id = crypto.randomUUID()
        const baseline = sql
          .exec<{ last: number }>("SELECT COALESCE(MAX(id),0) AS last FROM messages")
          .one().last
        sql.exec(
          "INSERT INTO schedules VALUES(?,?,?,?,'pending',NULL)",
          id,
          actor,
          JSON.stringify({ input, baseline }),
          whenAt,
        )
        return { id, whenAt }
      }
      case "list_scheduled":
        return {
          scheduled: sql
            .exec<Pending>(
              "SELECT * FROM schedules WHERE actor=? OR ?='@owner' ORDER BY status='pending' DESC,whenAt DESC LIMIT 100",
              actor,
              actor,
            )
            .toArray()
            .map(({ command, ...row }) => ({ ...row, ...decode(command).input })),
        }
      case "cancel_scheduled":
        return sql.exec(
          "UPDATE schedules SET status='cancelled' WHERE id=? AND (actor=? OR ?='@owner') AND status='pending'",
          input.id,
          actor,
          actor,
        ).rowsWritten
          ? { ok: true }
          : { error: "Schedule unavailable." }
      default: {
        const result = Effect.runSync(Effect.result(dispatch(sql, this.delivery, actor, input, this.paused)))
        return Result.isFailure(result) ? { error: result.failure.message } : result.success
      }
    }
  }
  next() {
    const next = this.paused
      ? null
      : this.sql
          .exec<{ due: number | null }>("SELECT MIN(whenAt) AS due FROM schedules WHERE status='pending'")
          .one().due
    const expiry = this.tasks.next()
    return next === null ? expiry : expiry === null ? next : Math.min(next, expiry)
  }
  tick() {
    this.tasks.expire()
    if (this.paused) return
    const now = Date.now()
    for (const row of this.sql
      .exec<Pending>(
        "SELECT * FROM schedules WHERE status='pending' AND whenAt<=? ORDER BY whenAt LIMIT 10",
        now,
      )
      .toArray()) {
      const {
        input: { message, ifNoReply },
        baseline,
      } = decode(row.command)
      const skip =
        ifNoReply &&
        "threadId" in message &&
        this.sql
          .exec(
            "SELECT id FROM messages WHERE threadId=? AND sender<>? AND id>? LIMIT 1",
            message.threadId,
            row.actor,
            baseline,
          )
          .toArray().length
      const result = skip
        ? {}
        : this.run(row.actor, "threadId" in message ? { op: "reply", ...message } : { op: "send", ...message })
      const reason = typeof result.error === "string" ? result.error : null
      const status = skip ? "skipped" : reason ? "failed" : "sent"
      this.sql.exec("UPDATE schedules SET status=?,reason=? WHERE id=?", status, reason, row.id)
      record(this.sql, "schedule." + status, row.actor, [row.actor], { id: row.id, reason })
    }
    this.sql.exec("DELETE FROM schedules WHERE status!='pending' AND whenAt<?", now - 30 * 86400000)
  }
}
const decode = (command: string) =>
  z.object({ input: schedule, baseline: z.number() }).parse(JSON.parse(command))
