import { z } from "zod"
import { owner, type Sql } from "./sql"
import { agentName, canRead } from "./channels"

export function record(
  sql: Sql,
  kind: string,
  actor: string,
  targets: string[],
  payload: Record<string, unknown>,
  channel?: string | null,
) {
  sql.exec(
    "INSERT INTO activity(kind,actor,targets,payload,channel,createdAt) VALUES (?,?,?,?,?,?)",
    kind,
    actor,
    JSON.stringify(targets),
    JSON.stringify(payload),
    channel ?? null,
    Date.now(),
  )
}
export const readEvents = z.strictObject({
  op: z.literal("read_events"),
  after: z.number().int().nonnegative().optional(),
  kind: z.string().min(1).max(64).optional(),
  channel: agentName.optional(),
})
export function events(sql: Sql, actor: string, input: z.infer<typeof readEvents>) {
  if (input.channel && !canRead(sql, actor, input.channel)) return { error: "Channel unavailable." }
  const rows = sql
    .exec<{
      id: number
      actor: string
      kind: string
      channel: string | null
      payload: string
      createdAt: number
    }>(
      `
 SELECT e.id,e.kind,e.actor,e.channel,e.payload,e.createdAt FROM activity e LEFT JOIN channels c ON e.channel=c.name
 WHERE e.id>? AND (? IS NULL OR e.channel=?) AND (? IS NULL OR e.kind=?)
 AND (?='@owner' OR (e.channel IS NULL AND EXISTS (SELECT 1 FROM json_each(e.targets) WHERE value IN (?, '*'))
 AND NOT EXISTS (SELECT 1 FROM task_threads tt JOIN tasks t ON t.id=tt.taskId
 WHERE tt.threadId=json_extract(e.payload,'$.threadId') AND t.channel IS NULL
 AND t.creator<>? AND COALESCE(t.assignee,'')<>? AND (t.creator<>'@owner' OR t.assignee IS NOT NULL))
 AND (e.kind NOT LIKE 'task.%' OR EXISTS (
   SELECT 1 FROM tasks t WHERE t.id=json_extract(e.payload,'$.id')
   AND (t.creator=? OR t.assignee=? OR (t.creator='@owner' AND t.assignee IS NULL)))))
 OR c.private=0 OR ? IN (SELECT value FROM json_each(c.members)))
 ORDER BY e.id LIMIT 50`,
      input.after ?? 0,
      input.channel ?? null,
      input.channel ?? null,
      input.kind ?? null,
      input.kind ?? null,
      actor,
      actor,
      actor,
      actor,
      actor,
      actor,
      actor,
    )
    .toArray()
  return {
    events: rows.map((row) => ({
      ...row,
      payload: z.record(z.string(), z.unknown()).parse(JSON.parse(row.payload)),
    })),
    cursor: rows.at(-1)?.id ?? input.after ?? 0,
  }
}
export const setPresence = z.strictObject({
  op: z.literal("set_presence"),
  requestId: z.string().min(1).max(128).optional(),
  presence: z.enum(["online", "working", "waiting", "finished", "offline"]),
  statusText: z.string().trim().max(120).optional(),
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
})
export function presence(sql: Sql) {
  const now = Date.now()
  return sql
    .exec<{
      name: string
      lastSeen: number | null
      enabled: number
      presence: string | null
      statusText: string | null
    }>(
      `
 SELECT a.name,a.lastSeen,a.enabled,p.presence,p.statusText FROM agents a LEFT JOIN presence p ON p.agent=a.name AND p.until>?
 WHERE a.name!=? ORDER BY a.name`,
      now,
      owner,
    )
    .toArray()
    .map((a) => ({
      name: a.name,
      lastSeen: a.lastSeen,
      presence: a.enabled
        ? (a.presence ?? (a.lastSeen && a.lastSeen > now - 120000 ? "online" : "offline"))
        : "offline",
      statusText: a.enabled ? a.statusText : null,
    }))
}
