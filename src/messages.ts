import { Data, Effect } from "effect"
import { z } from "zod"
import { agentName, audience, canRead, canPerform, contacts } from "./channels"
import { record } from "./activity"
import { owner, type Sql } from "./sql"
import { schemaName, structuredData, validData } from "./structured"
import {
  deliver,
  follow,
  markRead,
  mentions,
  requestId,
  readThrough,
  setFollow,
  subscriptions,
  threadInfo,
} from "./inbox"
import {
  channelPage,
  decode,
  inboxPage,
  messageLabels,
  query,
  search,
  searchMessages,
  type Row,
} from "./mail-query"
import { bodyText, metadata, mutate, mutations } from "./mail-write"

export { agentName, follow, markRead, searchMessages }
export { recent, replayMessage, messageView, type Message } from "./mail-query"
export type Delivery = {
  enqueue(agent: string, id: number, thread: string): void
  pruneThread?(threadId: string, members: string[]): void
}
const messageId = z.number().int().positive()
const content = {
  text: bodyText,
  labels: messageLabels.optional(),
  noSync: z.boolean().optional().describe("Keep this message off external integrations."),
  files: z.array(z.uuid()).max(10).optional(),
  schema: schemaName.optional(),
  data: structuredData.optional(),
  requestId,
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
export const reply = z.strictObject({
  threadId: z.uuid(),
  ifLatest: messageId.optional().describe("Reply only if this message is still the newest in the thread."),
  ...content,
})
export const readInbox = z.strictObject({ after: messageId.optional() })
export const readThread = z.strictObject({ threadId: z.uuid() })
export const readChannel = z.strictObject({
  channel: agentName,
  after: z.number().int().nonnegative().optional(),
})
export const acknowledge = z.strictObject({ ids: z.array(messageId).min(1).max(24), requestId })
export const react = z.strictObject({
  requestId,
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
  follow.extend({ op: z.literal("follow") }),
  z.strictObject({ op: z.literal("list_follows") }),
  markRead.extend({ op: z.literal("mark_read") }),
  searchMessages.extend({ op: z.literal("search_messages") }),
  ...mutations,
] as const
export type Command = z.infer<(typeof messageCommands)[number]>
class Rejected extends Data.TaggedError("Rejected")<{ message: string }> {}
const reject = (message: string) => Effect.fail(new Rejected({ message }))
export const dispatch = Effect.fnUntraced(function* (
  sql: Sql,
  wake: Delivery,
  me: string,
  command: Command,
  paused: boolean,
) {
  if (command.op === "list") return { me, paused, agents: contacts(sql) }
  if (command.op === "follow") return setFollow(sql, me, command)
  if (command.op === "list_follows") return subscriptions(sql, me)
  if (command.op === "mark_read") return readThrough(sql, me, command)
  if (command.op === "inbox") return inboxPage(sql, me, command.after ?? 0)
  if (command.op === "search_messages") return search(sql, me, command)
  if (command.op === "read_channel") {
    if (!canRead(sql, me, command.channel)) return yield* reject("Channel unavailable.")
    return channelPage(sql, command.channel, command.after ?? 0)
  }
  if (command.op === "ack") {
    const removed = sql.exec(
      "DELETE FROM inbox WHERE recipient=? AND message IN (SELECT value FROM json_each(?)) RETURNING message",
      me,
      JSON.stringify(command.ids),
    )
    return { acknowledged: removed.toArray().length }
  }
  if (command.op === "send" && !!command.channel === !!command.to)
    return yield* reject("Choose either recipients or one channel.")
  const threadId =
    command.op === "send"
      ? crypto.randomUUID()
      : "messageId" in command
        ? sql
            .exec<{ threadId: string }>("SELECT threadId FROM messages WHERE id=?", command.messageId)
            .toArray()[0]?.threadId
        : command.threadId
  if (!threadId) return yield* reject("Thread unavailable.")
  const thread =
    command.op === "send"
      ? { members: [me, ...(command.to ?? [])].join(","), channel: command.channel }
      : threadInfo(sql, threadId)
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
  const permission = command.op === "react" ? "react" : "messageId" in command ? "edit" : "post"
  if (channel && !canPerform(sql, me, channel, permission)) return yield* reject("Channel is read only.")
  if (command.op === "edit_message" || command.op === "delete_message" || command.op === "label_message") {
    if (paused) return yield* reject("Delivery is paused.")
    return mutate(sql, wake, me, command, participants)
  }
  if (command.op === "react") {
    if (paused) return yield* reject("Delivery is paused.")
    const { messageId, emoji } = command
    const meta = sql
      .exec<{ deleted: number; noSync: number }>(
        "SELECT deleted,noSync FROM mail_meta WHERE messageId=?",
        messageId,
      )
      .toArray()[0]
    if (meta?.deleted) return yield* reject("Message already deleted.")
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
    record(
      sql,
      "reaction.changed",
      me,
      participants,
      { messageId, threadId, emoji, added: !removed, ...(meta?.noSync ? { noSync: true } : {}) },
      channel,
    )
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
        !!row.noSync !== !!command.noSync ||
        JSON.stringify(previous.labels ?? []) !== JSON.stringify([...new Set(command.labels)]) ||
        row.schema !== (command.schema ?? null) ||
        row.data !== (command.data ? JSON.stringify(command.data) : null) ||
        JSON.stringify(previous.files?.map((f) => f.id).sort() ?? []) !== JSON.stringify([...files].sort())
      )
        return yield* reject("That requestId was already used for another message.")
      return { message: previous }
    }
  }
  if (paused) return yield* reject("The owner has paused delivery.")
  if (
    command.op === "reply" &&
    command.ifLatest !== undefined &&
    sql.exec<{ id: number | null }>("SELECT MAX(id) AS id FROM messages WHERE threadId=?", threadId).one()
      .id !== command.ifLatest
  )
    return yield* reject("A newer message arrived. Read the thread before replying.")
  if (!validData(sql, command.schema, command.data))
    return yield* reject("Message data must match a registered schema.")
  const now = Date.now()
  const counts = sql
    .exec<{ day: number; minute: number }>(
      `SELECT count(*) AS day,count(*) FILTER(WHERE createdAt>?) AS minute
   FROM messages WHERE sender=? AND createdAt>? AND op IN ('send','reply')`,
      now - 60000,
      me,
      now - 86400000,
    )
    .one()
  if (counts.minute >= 20 || counts.day >= 200)
    return yield* reject("Send limit reached. Stop and ask the owner before retrying.")
  if (
    command.op === "reply" &&
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM messages WHERE threadId=? AND op IN ('send','reply')",
        threadId,
      )
      .one().n >= 24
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
  const names = mentions(command.text, participants)
  metadata(sql, id, command.labels ?? [], names, !!command.noSync)
  deliver(sql, wake, me, id, threadId, channel ?? null, participants, names)
  record(
    sql,
    command.op === "send" ? "message.posted" : "message.replied",
    me,
    participants,
    { id, threadId, schema: command.schema, noSync: command.noSync, labels: command.labels, mentions: names },
    channel,
  )
  return { message: decode(sql.exec<Row>(query + " WHERE m.id=?", id).one()) }
})
