import { Data, Effect } from "effect"
import { z } from "zod"
import { agentName, audience, canRead, canWrite, contacts } from "./channels"
import { record } from "./activity"
import { owner, type Sql } from "./sql"
import { schemaName, structuredData, validData } from "./structured"
export { agentName }
export type Delivery = { enqueue(agent: string, id: number, thread: string): void }
const messageId = z.number().int().positive()
const content = {
  text: z.string().trim().min(1).max(4000),
  files: z.array(z.uuid()).max(10).optional(),
  schema: schemaName.optional(),
  data: structuredData.optional(),
  requestId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Stable key for retries. Use a different value for each new message."),
}
export const send = z.strictObject({
  to: z
    .array(z.union([agentName, z.literal(owner)]))
    .min(1)
    .max(7)
    .optional()
    .describe("Other agent names or @owner. Omit for channel posts."),
  channel: agentName.optional(),
  ...content,
})
export const reply = z.strictObject({ threadId: z.uuid(), ...content })
export const readInbox = z.strictObject({ after: messageId.optional() })
export const readThread = z.strictObject({ threadId: z.uuid() })
export const readChannel = z.strictObject({
  channel: agentName,
  after: z.number().int().nonnegative().optional(),
})
export const acknowledge = z.strictObject({ ids: z.array(messageId).min(1).max(24) })
export const react = z.strictObject({
  messageId,
  emoji: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(
      /^[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}]+(?:\uFE0F|\u200D[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}]+)*$/u,
    ),
})
export const messageCommands = [
  z.strictObject({ op: z.literal("list") }),
  send.extend({ op: z.literal("send") }),
  reply.extend({ op: z.literal("reply") }),
  readInbox.extend({ op: z.literal("inbox") }),
  readThread.extend({ op: z.literal("thread") }),
  acknowledge.extend({ op: z.literal("ack") }),
  readChannel.extend({ op: z.literal("read_channel") }),
  react.extend({ op: z.literal("react") }),
] as const
export type Command = z.infer<(typeof messageCommands)[number]>
type Row = {
  id: number
  threadId: string
  sender: string
  members: string
  text: string
  createdAt: number
  op: string
  channel: string | null
  files: string
  reactions: string
  schema: string | null
  data: string | null
}
const query = `SELECT m.op,m.id,m.threadId,m.sender,t.members,m.text,m.createdAt,c.channel,s.schema,s.data,
  (SELECT json_group_array(json_object('id',f.id,'name',f.name,'type',f.type,'size',f.size))
    FROM files f WHERE f.messageId=m.id) AS files,
  (SELECT json_group_array(json_object('actor',r.actor,'emoji',r.emoji)) FROM reactions r WHERE r.messageId=m.id) AS reactions
 FROM messages m JOIN threads t ON m.threadId=t.id
 LEFT JOIN channel_threads c ON c.threadId=t.id LEFT JOIN structured s ON s.messageId=m.id`
const fileList = z.array(z.object({ id: z.string(), name: z.string(), type: z.string(), size: z.number() }))
const decode = ({ members, op: _op, channel, files, reactions, data, schema, ...row }: Row) => ({
  ...row,
  participants: members.split(",").filter(Boolean),
  ...(channel ? { channel } : {}),
  ...(files !== "[]" ? { files: fileList.parse(JSON.parse(files)) } : {}),
  ...(reactions !== "[]"
    ? { reactions: z.array(z.object({ actor: z.string(), emoji: z.string() })).parse(JSON.parse(reactions)) }
    : {}),
  ...(data && schema ? { data: structuredData.parse(JSON.parse(data)), schema } : {}),
})
export const recent = (sql: Sql) =>
  sql
    .exec<Row>(query + " ORDER BY m.id DESC LIMIT 100")
    .toArray()
    .reverse()
    .map(decode)
class Rejected extends Data.TaggedError("Rejected")<{ message: string }> {}
const reject = (message: string) => Effect.fail(new Rejected({ message }))
const pageSize = 12
export const dispatch = Effect.fnUntraced(function* (
  sql: Sql,
  wake: Delivery,
  me: string,
  command: Command,
  paused: boolean,
) {
  if (command.op === "list") return { me, paused, agents: contacts(sql) }
  if (command.op === "inbox" || command.op === "read_channel") {
    if (command.op === "read_channel" && !canRead(sql, me, command.channel))
      return yield* reject("Channel unavailable.")
    const rows =
      command.op === "inbox"
        ? sql
            .exec<Row>(
              query +
                ` JOIN inbox i ON i.message=m.id WHERE i.recipient=? AND i.message>? ORDER BY i.message LIMIT ?`,
              me,
              command.after ?? 0,
              pageSize + 1,
            )
            .toArray()
        : sql
            .exec<Row>(
              query + ` WHERE c.channel=? AND m.id>? ORDER BY m.id LIMIT ?`,
              command.channel,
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
  if (command.op === "send" && !!command.channel === !!command.to)
    return yield* reject("Choose either recipients or one channel.")
  const threadId =
    command.op === "send"
      ? crypto.randomUUID()
      : command.op === "react"
        ? sql
            .exec<{ threadId: string }>("SELECT threadId FROM messages WHERE id=?", command.messageId)
            .toArray()[0]?.threadId
        : command.threadId
  if (!threadId) return yield* reject("Thread unavailable.")
  const thread =
    command.op === "send"
      ? { members: [me, ...(command.to ?? [])].join(","), channel: command.channel }
      : sql
          .exec<{ members: string; channel: string | null }>(
            "SELECT t.members,c.channel FROM threads t LEFT JOIN channel_threads c ON c.threadId=t.id WHERE t.id=?",
            threadId,
          )
          .toArray()[0]
  if (!thread) return yield* reject("Thread unavailable.")
  const channel = thread.channel
  const participants = channel ? audience(sql, channel) : thread.members.split(",")
  if (channel ? !canRead(sql, me, channel) : me !== owner && !participants.includes(me))
    return yield* reject("Thread unavailable.")
  if (command.op === "thread")
    return {
      messages: sql
        .exec<Row>(query + " WHERE m.threadId=? ORDER BY m.id", threadId)
        .toArray()
        .map(decode),
    }
  if (channel && !canWrite(sql, me, channel)) return yield* reject("Channel is read only.")
  if (command.op === "react") {
    if (paused) return yield* reject("Delivery is paused.")
    const { messageId, emoji } = command
    const removed = sql.exec(
      "DELETE FROM reactions WHERE messageId=? AND actor=? AND emoji=?",
      messageId,
      me,
      emoji,
    ).rowsWritten
    if (!removed) {
      if (
        sql.exec("SELECT 1 FROM reactions WHERE messageId=? AND actor=?", messageId, me).toArray().length >= 8
      )
        return yield* reject("Reaction limit reached.")
      sql.exec("INSERT INTO reactions VALUES(?,?,?)", messageId, me, emoji)
    }
    record(sql, "reaction.changed", me, participants, { messageId, threadId, emoji, added: !removed }, channel)
    return { ok: true }
  }
  const members = channel ? "" : participants.join(",")
  const files = command.files ?? []
  if (new Set(participants).size !== participants.length)
    return yield* reject("List each recipient once and omit yourself.")
  if (command.requestId) {
    const row = sql.exec<Row>(query + " WHERE m.sender=? AND m.requestId=?", me, command.requestId).toArray()[0]
    if (row) {
      const previous = decode(row)
      if (
        row.text !== command.text ||
        row.members !== members ||
        row.op !== command.op ||
        (channel ?? null) !== row.channel ||
        (command.op === "reply" && row.threadId !== threadId) ||
        row.schema !== (command.schema ?? null) ||
        row.data !== (command.data ? JSON.stringify(command.data) : null) ||
        JSON.stringify(previous.files?.map((f) => f.id).sort() ?? []) !== JSON.stringify([...files].sort())
      )
        return yield* reject("That requestId was already used for another message.")
      return { message: previous }
    }
  }
  if (paused) return yield* reject("The owner has paused delivery.")
  if (!validData(sql, command.schema, command.data))
    return yield* reject("Message data must match a registered schema.")
  const now = Date.now()
  const counts = sql
    .exec<{ day: number; minute: number }>(
      `SELECT count(*) AS day,count(*) FILTER(WHERE createdAt>?) AS minute
   FROM messages WHERE sender=? AND createdAt>?`,
      now - 60000,
      me,
      now - 86400000,
    )
    .one()
  if (counts.minute >= 20 || counts.day >= 200)
    return yield* reject("Send limit reached. Stop and ask the owner before retrying.")
  if (
    command.op === "reply" &&
    sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages WHERE threadId=?", threadId).one().n >= 24
  )
    return yield* reject("Thread limit reached. Stop here and ask the owner to continue.")
  const agents = contacts(sql)
  if (participants.some((p) => p !== owner && !agents.includes(p)))
    return yield* reject("A participant is unknown or disabled.")
  const selected = JSON.stringify(files)
  if (
    files.length &&
    sql
      .exec(
        "SELECT id FROM files WHERE actor=? AND messageId IS NULL AND ready=1 AND id IN (SELECT value FROM json_each(?))",
        me,
        selected,
      )
      .toArray().length !== files.length
  )
    return yield* reject("Attachment unavailable or already sent.")
  if (command.op === "send") {
    sql.exec("INSERT INTO threads(id,members) VALUES (?,?)", threadId, members)
    if (channel) sql.exec("INSERT INTO channel_threads VALUES(?,?)", threadId, channel)
  }
  const { id } = sql
    .exec<{ id: number }>(
      `INSERT INTO messages(threadId,sender,text,createdAt,requestId,op) VALUES(?,?,?,?,?,?) RETURNING id`,
      threadId,
      me,
      command.text,
      now,
      command.requestId ?? null,
      command.op,
    )
    .one()
  if (command.data && command.schema)
    sql.exec("INSERT INTO structured VALUES(?,?,?)", id, command.schema, JSON.stringify(command.data))
  if (files.length)
    sql.exec("UPDATE files SET messageId=? WHERE id IN (SELECT value FROM json_each(?))", id, selected)
  for (const recipient of participants) {
    if (recipient === me || recipient === owner) continue
    sql.exec("INSERT INTO inbox VALUES(?,?)", recipient, id)
    wake.enqueue(recipient, id, threadId)
  }
  record(
    sql,
    command.op === "send" ? "message.posted" : "message.replied",
    me,
    participants,
    { id, threadId, schema: command.schema },
    channel,
  )
  return { message: decode(sql.exec<Row>(query + " WHERE m.id=?", id).one()) }
})
