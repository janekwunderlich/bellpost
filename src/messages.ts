import { Data, Effect } from "effect"
import { z } from "zod"
import type { Wake } from "./wake"

export const agentName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
const messageId = z.number().int().positive()
const text = z.string().trim().min(1).max(4000)
const requestId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Stable key for retries. Use a different value for each new message.")
export const send = z.strictObject({
  to: z.array(agentName).min(1).max(7).describe("Other agent names. All participants see all replies."),
  text,
  requestId,
})
export const reply = z.strictObject({ threadId: z.uuid(), text, requestId })
export const readInbox = z.strictObject({
  after: messageId.optional().describe("Return unacknowledged messages after this message ID."),
})
export const readThread = z.strictObject({ threadId: z.uuid() })
export const acknowledge = z.strictObject({ ids: z.array(messageId).min(1).max(24) })
export type Command =
  | { op: "list" }
  | ({ op: "send" } & z.infer<typeof send>)
  | ({ op: "reply" } & z.infer<typeof reply>)
  | ({ op: "inbox" } & z.infer<typeof readInbox>)
  | ({ op: "thread" } & z.infer<typeof readThread>)
  | ({ op: "ack" } & z.infer<typeof acknowledge>)

type Row = {
  id: number
  threadId: string
  sender: string
  members: string
  text: string
  createdAt: number
  op: string
}
const decode = ({ members, op: _op, ...row }: Row) => ({ ...row, participants: members.split(",") })
const query =
  "SELECT m.op,m.id,m.threadId,m.sender,t.members,m.text,m.createdAt FROM messages m JOIN threads t ON m.threadId=t.id"
class Rejected extends Data.TaggedError("Rejected")<{ message: string }> {}
const reject = (message: string) => Effect.fail(new Rejected({ message }))
const pageSize = 12
const threadLimit = 24

export const recent = (sql: SqlStorage) =>
  sql
    .exec<Row>(query + " ORDER BY m.id DESC LIMIT 100")
    .toArray()
    .reverse()
    .map(decode)

// All checks precede writes. The enclosing Durable Object runs the entire Effect
// synchronously inside a SQLite transaction, including insertion of wake-up jobs.
export const dispatch = Effect.fnUntraced(function* (
  sql: SqlStorage,
  wake: Wake,
  me: string,
  command: Command,
  paused: boolean,
) {
  if (command.op === "list") {
    return {
      me,
      paused,
      agents: sql
        .exec<{ name: string }>("SELECT name FROM agents WHERE enabled=1 ORDER BY name")
        .toArray()
        .map((a) => a.name),
    }
  }
  if (command.op === "inbox") {
    const rows = sql
      .exec<Row>(
        query +
          ` JOIN inbox i ON i.message=m.id
      WHERE i.recipient=? AND i.message>? ORDER BY i.message LIMIT ?`,
        me,
        command.after ?? 0,
        pageSize + 1,
      )
      .toArray()
    return {
      messages: rows.slice(0, pageSize).map(decode),
      nextAfter: rows.length > pageSize ? rows[pageSize - 1]?.id : null,
    }
  }
  if (command.op === "ack") {
    const removed = sql.exec(
      "DELETE FROM inbox WHERE recipient=? AND message IN (SELECT value FROM json_each(?))",
      me,
      JSON.stringify(command.ids),
    )
    return { acknowledged: removed.rowsWritten }
  }
  const threadId = command.op === "send" ? crypto.randomUUID() : command.threadId
  const participants =
    command.op === "send"
      ? [me, ...command.to]
      : sql
          .exec<{ members: string }>("SELECT members FROM threads WHERE id=?", threadId)
          .toArray()[0]
          ?.members.split(",")
  if (!participants?.includes(me)) return yield* reject("Thread unavailable.")
  if (command.op === "thread") {
    return {
      messages: sql
        .exec<Row>(query + " WHERE m.threadId=? ORDER BY m.id", threadId)
        .toArray()
        .map(decode),
    }
  }
  if (new Set(participants).size !== participants.length)
    return yield* reject("List each recipient once and omit yourself.")
  const members = participants.join(",")
  if (command.requestId) {
    const existing = sql
      .exec<Row>(query + " WHERE m.sender=? AND m.requestId=?", me, command.requestId)
      .toArray()[0]
    if (existing) {
      if (
        existing.text !== command.text ||
        existing.members !== members ||
        existing.op !== command.op ||
        (command.op === "reply" && existing.threadId !== threadId)
      )
        return yield* reject("That requestId was already used for another message.")
      return { message: decode(existing) }
    }
  }
  if (paused) return yield* reject("The owner has paused delivery.")
  const now = Date.now()
  const counts = sql
    .exec<{ day: number; minute: number }>(
      `SELECT count(*) AS day,
    count(*) FILTER(WHERE createdAt>?) AS minute FROM messages WHERE sender=? AND createdAt>?`,
      now - 60_000,
      me,
      now - 86400_000,
    )
    .one()
  if (counts.minute >= 20 || counts.day >= 200)
    return yield* reject("Send limit reached. Stop and ask the owner before retrying.")
  if (
    command.op === "reply" &&
    sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE threadId=?", threadId).one().n >=
      threadLimit
  )
    return yield* reject("Thread limit reached. Stop here and ask the owner to continue.")
  const available = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM agents WHERE enabled=1 AND name IN (SELECT value FROM json_each(?))",
      JSON.stringify(participants),
    )
    .one()
  if (available.n !== participants.length) return yield* reject("A participant is unknown or disabled.")
  if (command.op === "send") sql.exec("INSERT INTO threads(id,members) VALUES (?,?)", threadId, members)
  const { id } = sql
    .exec<{ id: number }>(
      `INSERT INTO messages(threadId,sender,text,createdAt,requestId,op)
    VALUES (?,?,?,?,?,?) RETURNING id`,
      threadId,
      me,
      command.text,
      now,
      command.requestId ?? null,
      command.op,
    )
    .one()
  for (const recipient of participants) {
    if (recipient === me) continue
    sql.exec("INSERT INTO inbox(recipient,message) VALUES (?,?)", recipient, id)
    wake.enqueue(recipient, id, threadId)
  }
  return { message: { id, threadId, sender: me, participants, text: command.text, createdAt: now } }
})
