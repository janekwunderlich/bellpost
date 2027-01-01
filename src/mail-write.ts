import { z } from "zod"
import { record } from "./activity"
import { type Delivery } from "./messages"
import { mentions, notifyNewMentions, requestId } from "./inbox"
import { messageLabels, query, decode, type Row } from "./mail-query"
import { type Sql, owner } from "./sql"

export const bodyText = z.string().trim().min(1).max(4000)
const check = { messageId: z.number().int().positive(), revision: z.number().int().positive(), requestId }
export const mutations = [
  z.strictObject({ op: z.literal("edit_message"), ...check, text: bodyText }),
  z.strictObject({ op: z.literal("delete_message"), ...check }),
  z.strictObject({ op: z.literal("label_message"), ...check, labels: messageLabels }),
] as const
type Mutation = z.infer<(typeof mutations)[number]>

export function metadata(
  sql: Sql,
  id: number,
  labels: string[],
  names: string[],
  noSync: boolean,
  revision = 1,
  deleted = false,
) {
  sql.exec(
    `INSERT INTO mail_meta(messageId,revision,editedAt,deleted,labels,mentions,noSync) VALUES (?,?,?,?,?,?,?)
   ON CONFLICT(messageId) DO UPDATE SET revision=excluded.revision,editedAt=excluded.editedAt,
   deleted=excluded.deleted,labels=excluded.labels,mentions=excluded.mentions`,
    id,
    revision,
    revision === 1 ? null : Date.now(),
    Number(deleted),
    JSON.stringify([...new Set(labels)]),
    JSON.stringify(names),
    Number(noSync),
  )
}

// Room and the embedded backends serialize the revision check and mutation in one transaction.
export function mutate(sql: Sql, wake: Delivery, actor: string, input: Mutation, participants: string[]) {
  const id = input.messageId
  const row = sql.exec<Row>(query + " WHERE m.id=?", id).one()
  if (row.deleted) return { error: "Message already deleted." }
  if (
    input.op !== "label_message" &&
    actor !== row.sender &&
    !(input.op === "delete_message" && actor === owner)
  )
    return { error: "Only the author can change this message." }
  if (row.revision !== input.revision)
    return { error: "Message changed. Read the latest revision before retrying." }
  const { channel, threadId } = row
  if (
    input.op !== "label_message" &&
    row.taskId &&
    (row.op === "task" ||
      row.op === "task_result" ||
      !sql.exec("SELECT 1 FROM messages WHERE threadId=? AND id<? LIMIT 1", threadId, id).toArray().length)
  )
    return { error: "This message is part of the task record." }
  const previous = decode(row)
  const deleted = input.op === "delete_message"
  const labels = deleted ? [] : input.op === "label_message" ? input.labels : (previous.labels ?? [])
  const names = deleted
    ? []
    : input.op === "edit_message"
      ? mentions(input.text, participants)
      : (previous.mentions ?? [])
  if (deleted) {
    sql.exec("UPDATE messages SET text='' WHERE id=?", id)
    sql.exec("DELETE FROM inbox WHERE message=?", id)
    sql.exec("DELETE FROM structured WHERE messageId=?", id)
    sql.exec("DELETE FROM reactions WHERE messageId=?", id)
    // Invalidate immediately. The orphan alarm removes the private R2 objects.
    sql.exec("UPDATE files SET ready=-1,messageId=NULL WHERE messageId=?", id)
  } else if (input.op === "edit_message") {
    sql.exec("UPDATE messages SET text=? WHERE id=?", input.text, id)
    notifyNewMentions(sql, wake, actor, id, threadId, names, previous.mentions ?? [])
  }
  metadata(sql, id, labels, names, !!row.noSync, input.revision + 1, deleted)
  const kind = deleted ? "message.deleted" : input.op === "edit_message" ? "message.edited" : "message.labeled"
  record(
    sql,
    kind,
    actor,
    participants,
    { id, threadId, revision: input.revision + 1, noSync: !!row.noSync },
    channel,
  )
  return { message: decode(sql.exec<Row>(query + " WHERE m.id=?", id).one()) }
}
