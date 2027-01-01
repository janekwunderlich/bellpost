import { canPerform, contacts } from "./channels"
import { removeThreadAccess, taskNotice } from "./inbox"
import type { Delivery } from "./messages"
import { owner, type Sql } from "./sql"
import type { Task } from "./task-contract"

type Details = Pick<Task, "id" | "creator" | "channel" | "assignee" | "title" | "createdAt">
export type Link = { threadId: string; adopted: number }

export function taskReaders(task: Pick<Task, "assignee" | "creator">) {
  if (!task.assignee && task.creator === owner) return ["*"]
  return [...new Set([task.creator, task.assignee].filter((name): name is string => !!name && name !== owner))]
}

function directMembers(sql: Sql, task: Pick<Task, "assignee" | "creator">) {
  const readers = taskReaders(task)
  return [owner, ...(readers.includes("*") ? contacts(sql) : readers)]
}

// An adopted direct conversation must keep exactly its original readership.
// A task-native conversation instead follows the task's access on reassignment.
export function adoption(sql: Sql, actor: string, threadId: string, assignee: string | null) {
  const root = sql
    .exec<{ members: string; channel: string | null; sender: string; text: string }>(
      `
    SELECT t.members,c.channel,m.sender,m.text FROM threads t
    JOIN messages m ON m.threadId=t.id
    LEFT JOIN channel_threads c ON c.threadId=t.id
    WHERE t.id=? ORDER BY m.id LIMIT 1`,
      threadId,
    )
    .toArray()[0]
  if (!root || !root.text || (actor !== owner && root.sender !== actor)) return { error: "Thread unavailable." }
  if (root.channel && !canPerform(sql, actor, root.channel, "tasks")) return { error: "Thread unavailable." }
  if (!root.channel) {
    const original = root.members.split(",").filter((m) => m !== owner)
    const readers = taskReaders({ creator: actor, assignee })
    if (original.length !== readers.length || !readers.every((name) => original.includes(name)))
      return { error: "A direct thread requires the original readers. Check the assignee." }
  }
  if (sql.exec("SELECT 1 FROM task_threads WHERE threadId=?", threadId).toArray().length)
    return { error: "This thread is already a task." }
  return { channel: root.channel, title: Array.from(root.text).slice(0, 120).join("").trim() }
}

function append(
  sql: Sql,
  threadId: string,
  sender: string,
  text: string,
  createdAt: number,
  op: "task" | "task_result",
) {
  sql.exec(
    "INSERT INTO messages(threadId,sender,text,createdAt,op) VALUES(?,?,?,?,?)",
    threadId,
    sender,
    text,
    createdAt,
    op,
  )
}

export function linkTask(sql: Sql, task: Details, existing?: string): Link {
  const threadId = existing ?? crypto.randomUUID()
  if (!existing) {
    const members = task.channel ? "" : directMembers(sql, task).join(",")
    sql.exec("INSERT INTO threads(id,members) VALUES(?,?)", threadId, members)
    if (task.channel)
      sql.exec("INSERT INTO channel_threads(threadId,channel) VALUES(?,?)", threadId, task.channel)
    append(sql, threadId, task.creator, task.title, task.createdAt, "task")
  }
  const adopted = Number(!!existing)
  sql.exec("INSERT INTO task_threads(taskId,threadId,adopted) VALUES(?,?,?)", task.id, threadId, adopted)
  return { threadId, adopted }
}

export function migrateThreads(sql: Sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS task_threads (
      taskId TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
      threadId TEXT UNIQUE NOT NULL REFERENCES threads(id), adopted INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_migrations(version INTEGER PRIMARY KEY);
  `)
  if (sql.exec("SELECT 1 FROM task_migrations WHERE version=1").toArray().length) return
  // Existing tasks acquire one root without sending historical notifications.
  for (const task of sql
    .exec<Details>(
      `
    SELECT id,creator,channel,assignee,title,createdAt FROM tasks
    WHERE NOT EXISTS (SELECT 1 FROM task_threads WHERE taskId=tasks.id) ORDER BY createdAt
  `,
    )
    .toArray())
    linkTask(sql, task)
  sql.exec("INSERT INTO task_migrations(version) VALUES(1)")
}

export function syncPublicThreads(sql: Sql) {
  sql.exec(
    `UPDATE threads SET members=? WHERE id IN (
    SELECT tt.threadId FROM task_threads tt JOIN tasks t ON t.id=tt.taskId
    WHERE t.channel IS NULL AND t.creator=? AND t.assignee IS NULL AND tt.adopted=0
  )`,
    [owner, ...contacts(sql)].join(","),
    owner,
  )
}

export function reassignThread(sql: Sql, delivery: Delivery, task: Details & Link) {
  if (task.channel || task.adopted) return
  const members = directMembers(sql, task)
  sql.exec("UPDATE threads SET members=? WHERE id=?", members.join(","), task.threadId)
  removeThreadAccess(sql, task.threadId, members)
  delivery.pruneThread?.(task.threadId, members)
  // Scheduled replies were written for the previous audience.
  sql.exec(
    `UPDATE schedules SET status='cancelled', reason='Task audience changed'
    WHERE status='pending' AND json_extract(command,'$.input.message.threadId')=?`,
    task.threadId,
  )
}

export function announce(
  sql: Sql,
  delivery: Delivery,
  task: Details & Link,
  reason: "assigned" | "ready" | "result",
  reply?: { actor: string; text: string },
) {
  if (reply) append(sql, task.threadId, reply.actor, reply.text, Date.now(), "task_result")
  taskNotice(sql, delivery, task.assignee, task.threadId, reason, task.creator)
}
