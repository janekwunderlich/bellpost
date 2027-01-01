import { z } from "zod"
import { owner, type Sql } from "./sql"

export const agentName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
export const channelInput = z.strictObject({
  op: z.literal("channel"),
  name: agentName,
  private: z.boolean(),
  members: z.array(agentName).max(32),
  writers: z.array(agentName).max(32),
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
  if (!getChannel(sql, name) && channels(sql, owner).length >= 100) return { error: "Channel limit reached." }
  sql.exec(
    "INSERT INTO channels VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET private=excluded.private, members=excluded.members,writers=excluded.writers",
    name,
    Number(input.private),
    JSON.stringify([...new Set(members)]),
    JSON.stringify([...new Set(writers)]),
  )
  if (input.private) {
    sql.exec(
      `DELETE FROM inbox WHERE message IN (SELECT id FROM messages JOIN channel_threads USING(threadId) WHERE channel=?)
     AND recipient NOT IN (SELECT value FROM json_each(?))`,
      name,
      JSON.stringify(members),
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
