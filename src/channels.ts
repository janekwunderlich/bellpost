import { z } from "zod"
import { owner, type Sql } from "./sql"

export const agentName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
export const capability = z.enum(["post", "react", "edit", "tasks"])
export const grants = z.array(z.strictObject({ actor: agentName, actions: z.array(capability).max(4) })).max(32)
export const channelInput = z.strictObject({
  op: z.literal("channel"),
  name: agentName,
  private: z.boolean(),
  members: z.array(agentName).max(32),
  writers: z.array(agentName).max(32),
  grants: grants.optional(),
  requestId: z.string().min(1).max(128).optional(),
})
type Row = { name: string; private: number; members: string; writers: string }
const decode = (row: Row) => ({
  name: row.name,
  private: !!row.private,
  members: z.array(agentName).parse(JSON.parse(row.members)),
  writers: z.array(agentName).parse(JSON.parse(row.writers)),
})
export function getChannel(sql: Sql, name: string) {
  const row = sql.exec<Row>("SELECT * FROM channels WHERE name=?", name).toArray()[0]
  return row && decode(row)
}
export function canRead(sql: Sql, actor: string, channel: string) {
  const ch = getChannel(sql, channel)
  return !!ch && (actor === owner || !ch.private || ch.members.includes(actor))
}
export function canWrite(sql: Sql, actor: string, channel: string) {
  const ch = getChannel(sql, channel)
  return (
    !!ch &&
    (actor === owner ||
      ((!ch.private || ch.members.includes(actor)) && (!ch.writers.length || ch.writers.includes(actor))))
  )
}
export function canPerform(sql: Sql, actor: string, channel: string, action: z.infer<typeof capability>) {
  if (actor === owner) return true
  if (!canWrite(sql, actor, channel)) return false
  const row = sql
    .exec<{ actions: string }>("SELECT actions FROM channel_grants WHERE channel=? AND actor=?", channel, actor)
    .toArray()[0]
  return !row || capability.array().parse(JSON.parse(row.actions)).includes(action)
}
export function contacts(sql: Sql) {
  return sql
    .exec<{ name: string }>("SELECT name FROM agents WHERE enabled=1 ORDER BY name")
    .toArray()
    .map((a) => a.name)
}
export function channels(sql: Sql, actor: string) {
  return sql
    .exec<Row>("SELECT * FROM channels ORDER BY name")
    .toArray()
    .map(decode)
    .filter((c) => actor === owner || !c.private || c.members.includes(actor))
    .map((c) => {
      const rows = sql
        .exec<{ actor: string; actions: string }>(
          "SELECT actor,actions FROM channel_grants WHERE channel=? AND (actor=? OR ?='@owner') ORDER BY actor",
          c.name,
          actor,
          actor,
        )
        .toArray()
      return rows.length
        ? {
            ...c,
            grants: rows.map((row) => ({
              actor: row.actor,
              actions: capability.array().parse(JSON.parse(row.actions)),
            })),
          }
        : c
    })
}
export function saveChannel(sql: Sql, input: z.infer<typeof channelInput>) {
  const { name, members, writers } = input
  const agents = sql
    .exec<{ name: string }>("SELECT name FROM agents")
    .toArray()
    .map((a) => a.name)
  if (
    [...members, ...writers].some((a) => !agents.includes(a)) ||
    (input.private && writers.some((a) => !members.includes(a)))
  )
    return { error: "Check channel members and writers." }
  if (input.grants) {
    const seen = new Set<string>()
    for (const grant of input.grants) {
      if (
        !agents.includes(grant.actor) ||
        seen.has(grant.actor) ||
        (input.private && !members.includes(grant.actor))
      )
        return { error: "Check channel permissions." }
      seen.add(grant.actor)
    }
  }
  if (!getChannel(sql, name) && channels(sql, owner).length >= 100) return { error: "Channel limit reached." }
  sql.exec(
    "INSERT INTO channels VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET private=excluded.private, members=excluded.members,writers=excluded.writers",
    name,
    Number(input.private),
    JSON.stringify([...new Set(members)]),
    JSON.stringify([...new Set(writers)]),
  )
  if (input.grants) {
    sql.exec("DELETE FROM channel_grants WHERE channel=?", name)
    for (const grant of input.grants)
      sql.exec(
        "INSERT INTO channel_grants(channel,actor,actions) VALUES(?,?,?)",
        name,
        grant.actor,
        JSON.stringify([...new Set(grant.actions)]),
      )
  }
  return { ok: true }
}
export function audience(sql: Sql, channel: string) {
  const ch = getChannel(sql, channel)
  return ch ? contacts(sql).filter((agent) => !ch.private || ch.members.includes(agent)) : []
}
export function canSeeMessage(sql: Sql, actor: string, id: number) {
  const row = sql
    .exec<{ members: string; channel: string | null }>(
      `SELECT t.members,c.channel FROM messages m JOIN threads t ON t.id=m.threadId
   LEFT JOIN channel_threads c ON c.threadId=t.id WHERE m.id=?`,
      id,
    )
    .toArray()[0]
  return (
    !!row &&
    (actor === owner ||
      (row.channel ? canRead(sql, actor, row.channel) : row.members.split(",").includes(actor)))
  )
}
