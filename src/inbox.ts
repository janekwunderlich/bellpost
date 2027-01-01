import { agentName, audience, canRead } from "./channels"
import { owner, type Sql } from "./sql"
import { access } from "./mail-query"
import type { Delivery } from "./messages"
import { z } from "zod"

export const requestId = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Reuse the same key and arguments only when retrying this write.")
export const follow = z.strictObject({
  threadId: z.uuid().optional(),
  channel: agentName.optional(),
  following: z.boolean(),
  requestId,
})
export const markRead = z.strictObject({
  threadId: z.uuid(),
  through: z.number().int().positive().optional(),
  requestId,
})

// Leave older inbox rows intact. New reasons disappear when a message is acknowledged.
export function mailTables(sql: Sql) {
  sql.exec(`
 CREATE TABLE IF NOT EXISTS mail_meta(
   messageId INTEGER PRIMARY KEY REFERENCES messages(id), revision INTEGER NOT NULL, editedAt INTEGER, deleted INTEGER NOT NULL,
   labels TEXT NOT NULL, mentions TEXT NOT NULL, noSync INTEGER NOT NULL
 );
 CREATE TABLE IF NOT EXISTS mail_follows(
   actor TEXT NOT NULL REFERENCES agents(name),kind TEXT NOT NULL,target TEXT NOT NULL,following INTEGER NOT NULL,
   PRIMARY KEY(actor,kind,target)
 );
 CREATE INDEX IF NOT EXISTS mail_targets ON mail_follows(kind,target);
 CREATE TABLE IF NOT EXISTS mail_reasons(
   recipient TEXT NOT NULL,message INTEGER NOT NULL,reason TEXT NOT NULL,
   PRIMARY KEY(recipient,message,reason),
   FOREIGN KEY(recipient,message) REFERENCES inbox(recipient,message) ON DELETE CASCADE
 );`)
}

export function threadInfo(sql: Sql, threadId: string) {
  return sql
    .exec<{ members: string; channel: string | null }>(
      "SELECT t.members,c.channel FROM threads t LEFT JOIN channel_threads c ON c.threadId=t.id WHERE t.id=?",
      threadId,
    )
    .toArray()[0]
}
export function mayReadThread(sql: Sql, actor: string, threadId: string) {
  const t = threadInfo(sql, threadId)
  return (
    !!t &&
    (actor === owner || (t.channel ? canRead(sql, actor, t.channel) : t.members.split(",").includes(actor)))
  )
}

export function setFollow(sql: Sql, actor: string, command: z.infer<typeof follow>) {
  const { threadId, channel, following } = command
  const target = channel ?? threadId
  if (!target || (threadId && channel)) return { error: "Choose one channel or thread." }
  if (channel ? !canRead(sql, actor, channel) : !mayReadThread(sql, actor, target))
    return { error: "Subscription unavailable." }
  sql.exec(
    `INSERT INTO mail_follows(actor,kind,target,following) VALUES (?,?,?,?)
    ON CONFLICT(actor,kind,target) DO UPDATE SET following=excluded.following`,
    actor,
    channel ? "channel" : "thread",
    target,
    Number(following),
  )
  return { ok: true }
}
export function subscriptions(sql: Sql, actor: string) {
  const scope = access(actor)
  const entries = sql
    .exec<{ kind: string; target: string }>(
      `SELECT f.kind,f.target FROM mail_follows f JOIN channels ch ON f.target=ch.name
       WHERE f.actor=? AND f.kind='channel' AND f.following=1
         AND (?='@owner' OR ch.private=0 OR ? IN (SELECT value FROM json_each(ch.members)))
       UNION ALL
       SELECT f.kind,f.target FROM mail_follows f JOIN threads t ON f.target=t.id
       LEFT JOIN channel_threads c ON t.id=c.threadId
       WHERE f.actor=? AND f.kind='thread' AND f.following=1 AND ${scope.filter}
       ORDER BY target`,
      actor,
      actor,
      actor,
      actor,
      ...scope.args,
    )
    .toArray()
  const result: { channels: string[]; threads: string[] } = { channels: [], threads: [] }
  for (const { kind, target } of entries) (kind === "channel" ? result.channels : result.threads).push(target)
  return result
}

// Changing the audience must not bring back old pending notices on a later re-invite.
export function removeThreadAccess(sql: Sql, threadId: string, members: string[]) {
  const allowed = JSON.stringify([...members, owner])
  sql.exec(
    `DELETE FROM inbox WHERE message IN (SELECT id FROM messages WHERE threadId=?)
    AND recipient NOT IN (SELECT value FROM json_each(?))`,
    threadId,
    allowed,
  )
  sql.exec(
    `DELETE FROM mail_follows WHERE kind='thread' AND target=? AND actor NOT IN (SELECT value FROM json_each(?))`,
    threadId,
    allowed,
  )
}
export function pruneSubscriptions(sql: Sql, channel: string) {
  const allowed = JSON.stringify([...audience(sql, channel), owner])
  sql.exec(
    `DELETE FROM mail_follows WHERE actor NOT IN (SELECT value FROM json_each(?))
  AND ((kind='channel' AND target=?) OR (kind='thread' AND target IN (SELECT threadId FROM channel_threads WHERE channel=?)))`,
    allowed,
    channel,
    channel,
  )
  sql.exec(
    `DELETE FROM inbox WHERE recipient NOT IN (SELECT value FROM json_each(?))
   AND message IN (SELECT id FROM messages JOIN channel_threads USING(threadId) WHERE channel=?)`,
    allowed,
    channel,
  )
}
export function readThrough(sql: Sql, actor: string, command: z.infer<typeof markRead>) {
  if (!mayReadThread(sql, actor, command.threadId)) return { error: "Thread unavailable." }
  const result = sql.exec(
    `DELETE FROM inbox WHERE recipient=? AND message IN (SELECT id FROM messages WHERE threadId=?)
   AND message<=? RETURNING message`,
    actor,
    command.threadId,
    command.through ?? Number.MAX_SAFE_INTEGER,
  )
  return { acknowledged: result.toArray().length }
}

function track(sql: Sql, actor: string, threadId: string) {
  sql.exec(
    `INSERT INTO mail_follows(actor,kind,target,following) VALUES(?,'thread',?,1)
   ON CONFLICT(actor,kind,target) DO NOTHING`,
    actor,
    threadId,
  )
}
function notice(sql: Sql, wake: Delivery, recipient: string, id: number, threadId: string, reason: string) {
  sql.exec(
    "INSERT INTO inbox(recipient,message) VALUES (?,?) ON CONFLICT(recipient,message) DO NOTHING",
    recipient,
    id,
  )
  const added = sql.exec(
    "INSERT INTO mail_reasons(recipient,message,reason) VALUES (?,?,?) ON CONFLICT(recipient,message,reason) DO NOTHING",
    recipient,
    id,
    reason,
  )
  if (added.rowsWritten && recipient !== owner) wake.enqueue(recipient, id, threadId)
}
function preferences(sql: Sql, threadId: string, channel: string | null) {
  const rows = sql
    .exec<{ actor: string; kind: string; following: number }>(
      "SELECT actor,kind,following FROM mail_follows WHERE (kind='thread' AND target=?) OR (kind='channel' AND target=?)",
      threadId,
      channel,
    )
    .toArray()
  const threads = new Map<string, boolean>(),
    channels = new Map<string, boolean>()
  for (const r of rows) (r.kind === "thread" ? threads : channels).set(r.actor, !!r.following)
  return { threads, channels }
}

// A name in a message never adds it to the thread or changes its access.
export function mentions(text: string, participants: string[]) {
  const names = new Set<string>()
  for (const match of text.matchAll(/(?:^|[^\p{L}\p{N}_@])@([a-z][a-z0-9_-]{0,31})(?![\p{L}\p{N}_-])/gu)) {
    const name = match[1] === "owner" ? owner : match[1]
    if (name && (name === owner || participants.includes(name))) names.add(name)
  }
  return [...names]
}
export function deliver(
  sql: Sql,
  wake: Delivery,
  actor: string,
  id: number,
  threadId: string,
  channel: string | null,
  participants: string[],
  mentioned: string[],
) {
  const { threads, channels } = preferences(sql, threadId, channel)
  track(sql, actor, threadId)
  for (const recipient of new Set([...participants, owner])) {
    if (recipient === actor) continue
    if (mentioned.includes(recipient)) {
      track(sql, recipient, threadId)
      notice(sql, wake, recipient, id, threadId, "mention")
      continue
    }
    // Channel broadcasts and direct messages keep their existing defaults. A thread preference wins over the channel.
    const thread = threads.get(recipient)
    const subscribed = channel
      ? (channels.get(recipient) ?? recipient !== owner)
      : participants.includes(recipient)
    if (thread ?? subscribed)
      notice(sql, wake, recipient, id, threadId, thread ? "thread" : channel ? "channel" : "direct")
  }
}
export function notifyNewMentions(
  sql: Sql,
  wake: Delivery,
  actor: string,
  id: number,
  threadId: string,
  mentioned: string[],
  previous: string[],
) {
  for (const name of mentioned) {
    if (name === actor || previous.includes(name)) continue
    track(sql, name, threadId)
    notice(sql, wake, name, id, threadId, "mention")
  }
}

// Task notices point at real messages, so old clients can still acknowledge them.
// Assignment is targeted. Readiness and results also reach interested followers.
export function taskNotice(
  sql: Sql,
  wake: Delivery,
  assignee: string | null,
  threadId: string,
  reason: "assigned" | "ready" | "result",
  creator?: string,
) {
  const thread = threadInfo(sql, threadId)
  if (!thread) return
  const message = sql
    .exec<{ id: number; sender: string }>(
      `SELECT id,sender FROM messages WHERE threadId=? ORDER BY id ${reason === "result" ? "DESC" : "ASC"} LIMIT 1`,
      threadId,
    )
    .toArray()[0]
  if (!message) return
  const recipients = new Set<string>()
  if (assignee) recipients.add(assignee)
  if (reason !== "assigned") {
    const { threads, channels } = preferences(sql, threadId, thread.channel)
    for (const [name, following] of threads) if (following) recipients.add(name)
    for (const [name, following] of channels) if (following && threads.get(name) !== false) recipients.add(name)
  }
  if (reason === "result") {
    if (creator) recipients.add(creator)
    recipients.delete(message.sender)
  }
  const members = thread.channel ? audience(sql, thread.channel) : thread.members.split(",")
  for (const name of recipients)
    if (name === owner || members.includes(name)) notice(sql, wake, name, message.id, threadId, reason)
}
