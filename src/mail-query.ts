import { z } from "zod"
import { agentName, canSeeMessage } from "./channels"
import { owner, type Sql } from "./sql"
import { structuredData } from "./structured"

const fileList = z.array(z.object({ id: z.string(), name: z.string(), type: z.string(), size: z.number() }))
const reactionList = z.array(z.object({ actor: z.string(), emoji: z.string() }))
const labels = z.array(z.string().trim().min(1).max(64)).max(12)
export const messageLabels = labels
export const messageView = z.object({
  id: z.number(),
  text: z.string(),
  sender: z.string(),
  threadId: z.string(),
  createdAt: z.number(),
  participants: z.array(z.string()),
  channel: z.string().optional(),
  files: fileList.optional(),
  reactions: reactionList.optional(),
  schema: z.string().optional(),
  data: structuredData.optional(),
  revision: z.number(),
  editedAt: z.number().optional(),
  labels: labels.optional(),
  mentions: z.array(z.string()).optional(),
  deleted: z.boolean().optional(),
  noSync: z.boolean().optional(),
  taskId: z.string().optional(),
})
export type Message = z.infer<typeof messageView>
export const searchMessages = z.strictObject({
  query: z.string().trim().min(1).max(256).optional(),
  channel: agentName.optional(),
  sender: z.union([agentName, z.literal(owner)]).optional(),
  threadId: z.uuid().optional(),
  labels: labels.optional(),
  after: z.number().int().nonnegative().optional().describe("Use nextAfter for older messages."),
  mentions: z.union([agentName, z.literal(owner)]).optional(),
  noSync: z.boolean().optional(),
  includeDeleted: z.boolean().optional(),
  id: z.number().int().positive().optional(),
})
export type Row = {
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
  taskId: string | null
  revision: number
  labels: string | null
  mentions: string | null
  editedAt: number | null
  deleted: number | null
  noSync: number
}

const noSync = "CASE WHEN m.op IN ('task','task_result') THEN 1 ELSE COALESCE(mm.noSync,0) END"
export const query = `SELECT m.op,m.id,m.threadId,m.sender,t.members,m.text,m.createdAt,c.channel,s.schema,s.data,
  tt.taskId,COALESCE(mm.revision,1) AS revision,mm.editedAt,mm.deleted,mm.labels,mm.mentions,${noSync} AS noSync,
  (SELECT json_group_array(json_object('id',f.id,'name',f.name,'type',f.type,'size',f.size))
    FROM files f WHERE f.messageId=m.id) AS files,
  (SELECT json_group_array(json_object('actor',r.actor,'emoji',r.emoji)) FROM reactions r WHERE r.messageId=m.id) AS reactions
 FROM messages m JOIN threads t ON m.threadId=t.id
 LEFT JOIN channel_threads c ON c.threadId=t.id LEFT JOIN structured s ON s.messageId=m.id
 LEFT JOIN task_threads tt ON tt.threadId=t.id LEFT JOIN mail_meta mm ON mm.messageId=m.id`

const strings = z.array(z.string())
export function decode({
  members,
  op: _op,
  channel,
  files,
  reactions,
  data,
  schema,
  taskId,
  labels,
  mentions,
  editedAt,
  deleted,
  noSync,
  ...row
}: Row): Message {
  return {
    ...row,
    participants: members.split(",").filter(Boolean),
    ...(taskId ? { taskId } : {}),
    ...(channel ? { channel } : {}),
    ...(files !== "[]" ? { files: fileList.parse(JSON.parse(files)) } : {}),
    ...(reactions !== "[]" ? { reactions: reactionList.parse(JSON.parse(reactions)) } : {}),
    ...(data && schema ? { data: structuredData.parse(JSON.parse(data)), schema } : {}),
    ...(labels && labels !== "[]" ? { labels: strings.parse(JSON.parse(labels)) } : {}),
    ...(mentions && mentions !== "[]" ? { mentions: strings.parse(JSON.parse(mentions)) } : {}),
    ...(editedAt ? { editedAt } : {}),
    ...(deleted ? { deleted: true } : {}),
    ...(noSync ? { noSync: true } : {}),
  }
}
export const recent = (sql: Sql) =>
  sql
    .exec<Row>(query + " ORDER BY m.id DESC LIMIT 100")
    .toArray()
    .reverse()
    .map(decode)
export function replayMessage(sql: Sql, actor: string, id: number) {
  if (!canSeeMessage(sql, actor, id)) return { error: "Message unavailable." }
  return { message: decode(sql.exec<Row>(query + " WHERE m.id=?", id).one()) }
}

const pageSize = 12
function page(rows: Row[]) {
  return {
    messages: rows.slice(0, pageSize).map(decode),
    nextAfter: rows.length > pageSize ? rows[pageSize - 1]?.id : null,
  }
}
export function channelPage(sql: Sql, channel: string, after: number) {
  return page(
    sql
      .exec<Row>(query + " WHERE c.channel=? AND m.id>? ORDER BY m.id LIMIT ?", channel, after, pageSize + 1)
      .toArray(),
  )
}
const escapeLike = (value: string) => value.replace(/[!%_]/g, "!$&")

// Apply the current audience before LIMIT so private rows cannot hide visible results.
// Direct members are comma-delimited legacy identifiers. Escape '_' in their names.
export function access(actor: string) {
  if (actor === owner) return { filter: "1=1", args: [] }
  return {
    filter: `((c.channel IS NULL AND (','||t.members||',') LIKE ? ESCAPE '!')
  OR EXISTS(SELECT 1 FROM channels ch WHERE ch.name=c.channel AND
    (ch.private=0 OR ? IN (SELECT value FROM json_each(ch.members)))))`,
    args: ["%," + escapeLike(actor) + ",%", actor],
  }
}
export function search(sql: Sql, actor: string, input: z.infer<typeof searchMessages>) {
  const scope = access(actor)
  const filters = [scope.filter]
  const args: (string | number)[] = [...scope.args]
  function add(test: string, ...values: (string | number)[]) {
    filters.push(test)
    args.push(...values)
  }
  if (input.id) add("m.id=?", input.id)
  if (input.after) add("m.id<?", input.after)
  if (input.sender) add("m.sender=?", input.sender)
  if (input.channel) add("c.channel=?", input.channel)
  if (input.threadId) add("m.threadId=?", input.threadId)
  if (input.noSync !== undefined) add(noSync + "=?", Number(input.noSync))
  if (!input.includeDeleted) add("COALESCE(mm.deleted,0)=0")
  if (input.mentions) add("? IN (SELECT value FROM json_each(mm.mentions))", input.mentions)
  for (const label of input.labels ?? []) add("? IN (SELECT value FROM json_each(mm.labels))", label)
  if (input.query) {
    const term = "%" + escapeLike(input.query.toLowerCase()) + "%"
    add(
      `(LOWER(m.text) LIKE ? ESCAPE '!' OR LOWER(m.sender) LIKE ? ESCAPE '!'
    OR LOWER(c.channel) LIKE ? ESCAPE '!' OR EXISTS (SELECT 1 FROM files ff WHERE ff.messageId=m.id
    AND LOWER(ff.name) LIKE ? ESCAPE '!'))`,
      term,
      term,
      term,
      term,
    )
  }
  return page(
    sql
      .exec<Row>(
        query + " WHERE " + filters.join(" AND ") + " ORDER BY m.id DESC LIMIT ?",
        ...args,
        pageSize + 1,
      )
      .toArray(),
  )
}

export function inboxPage(sql: Sql, actor: string, after: number) {
  const scope = access(actor)
  const found = page(
    sql
      .exec<Row>(
        query +
          ` JOIN inbox i ON i.message=m.id
   WHERE i.recipient=? AND i.message>? AND ${scope.filter} ORDER BY i.message LIMIT ?`,
        actor,
        after,
        ...scope.args,
        pageSize + 1,
      )
      .toArray(),
  )
  const pending = ` FROM inbox i JOIN messages m ON m.id=i.message JOIN threads t ON t.id=m.threadId
   LEFT JOIN channel_threads c ON c.threadId=t.id`
  const unread = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n" + pending + " WHERE i.recipient=? AND " + scope.filter,
      actor,
      ...scope.args,
    )
    .one().n
  const threadIds = [...new Set(found.messages.map((m) => m.threadId))]
  const groups = threadIds.length
    ? sql
        .exec<{ threadId: string; message: number; reason: string }>(
          `
   SELECT m.threadId,i.message,COALESCE(mr.reason,CASE WHEN c.channel IS NULL THEN 'direct' ELSE 'channel' END) AS reason
   ${pending} LEFT JOIN mail_reasons mr ON mr.recipient=i.recipient AND mr.message=i.message
   WHERE i.recipient=? AND m.threadId IN (SELECT value FROM json_each(?)) ORDER BY i.message,mr.reason`,
          actor,
          JSON.stringify(threadIds),
        )
        .toArray()
    : []
  const items = threadIds.map((threadId) => {
    const rows = groups.filter((row) => row.threadId === threadId)
    return {
      threadId,
      unread: new Set(rows.map((row) => row.message)).size,
      reasons: [...new Set(rows.map((row) => row.reason))],
      lastMessageId: rows.at(-1)?.message ?? 0,
    }
  })
  return { ...found, items, unread }
}
