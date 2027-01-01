import { z } from "zod"
import { record } from "./activity"
import { agentName, canRead, canWrite, channels } from "./channels"
import { owner, type Sql } from "./sql"

const id = z.uuid()
const channel = agentName.optional()
const labels = z.array(z.string().trim().min(1).max(64)).max(12)
const status = z.enum(["ready", "waiting", "claimed", "blocked", "completed", "failed", "cancelled"])
const leaseSeconds = z.number().int().min(1).max(3600).optional()
const listTasks = z.strictObject({
  op: z.literal("list_tasks"),
  id: id.optional(),
  channel,
  status: status.optional(),
  labels: labels.optional(),
  after: id.optional(),
})
const createTask = z.strictObject({
  op: z.literal("create_task"),
  title: z.string().trim().min(1).max(240),
  channel,
  assignee: agentName.optional(),
  needs: z.array(id).max(16).optional(),
  labels: labels.optional(),
})
const claimTask = z.strictObject({
  op: z.literal("claim_task"),
  id: id.optional(),
  channel,
  labels: labels.optional(),
  leaseSeconds,
})
const updateTask = z.strictObject({
  op: z.literal("update_task"),
  id,
  action: z.enum(["block", "unblock", "cancel", "reopen", "complete", "assign", "fail", "release", "renew"]),
  lease: id.optional().describe("Use the lease returned by claim_task. Never put it in a message."),
  leaseSeconds,
  reason: z.string().trim().max(2000).optional(),
  result: z.string().trim().max(4000).optional(),
  assignee: agentName.nullable().optional(),
})
export const taskCommands = [listTasks, createTask, claimTask, updateTask] as const
export type TaskCommand = z.infer<(typeof taskCommands)[number]>

type Row = {
  id: string
  title: string
  creator: string
  channel: string | null
  assignee: string | null
  status: z.infer<typeof status>
  needs: string
  labels: string
  holder: string | null
  lease: string | null
  expiresAt: number | null
  result: string | null
  reason: string | null
  createdAt: number
  updatedAt: number
}
export type Task = Omit<Row, "lease" | "needs" | "labels"> & { needs: string[]; labels: string[] }
const terminal = (row: Row) => ["completed", "failed", "cancelled"].includes(row.status)
const unavailable = { error: "Task unavailable." }
const strings = (value: string) => z.array(z.string()).parse(JSON.parse(value))

// Room wraps each mutation and its activity records in one synchronous transaction.
export class Tasks {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, creator TEXT NOT NULL, channel TEXT,
        assignee TEXT, status TEXT NOT NULL, needs TEXT NOT NULL, labels TEXT NOT NULL,
        holder TEXT, lease TEXT, expiresAt INTEGER, result TEXT, reason TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_queue ON tasks(status, assignee);
      CREATE INDEX IF NOT EXISTS task_author ON tasks(creator, createdAt);
      CREATE INDEX IF NOT EXISTS task_expiry ON tasks(expiresAt) WHERE expiresAt IS NOT NULL;
    `)
  }

  private find(id: string) {
    return this.sql.exec<Row>("SELECT * FROM tasks WHERE id=?", id).toArray()[0]
  }

  private readers(row: Row) {
    if (!row.assignee && row.creator === owner) return ["*"]
    return [...new Set([row.creator, row.assignee].filter((a): a is string => !!a && a !== owner))]
  }

  private visible(actor: string, row: Row) {
    if (actor === owner) return true
    if (row.channel) return canRead(this.sql, actor, row.channel)
    const readers = this.readers(row)
    return readers.includes("*") || readers.includes(actor)
  }

  private worker(actor: string, channel: string | null) {
    if (actor === owner) return !channel || canWrite(this.sql, actor, channel)
    if (
      actor.startsWith("@") ||
      !this.sql.exec("SELECT 1 FROM agents WHERE name=? AND enabled=1", actor).toArray().length
    )
      return false
    return !channel || canWrite(this.sql, actor, channel)
  }

  private describe(actor: string, row: Row): Task {
    const { lease: _lease, needs, labels, ...task } = row
    // A reviewer can depend on another worker's private task without seeing its ID or contents.
    const visibleNeeds = strings(needs).filter((id) => {
      if (actor === owner) return true
      const dependency = this.find(id)
      return dependency && this.visible(actor, dependency)
    })
    return { ...task, needs: visibleNeeds, labels: strings(labels) }
  }

  private event(action: string, row: Row, actor: string) {
    const { id, title, status, assignee, holder, labels } = row
    record(
      this.sql,
      "task." + action,
      actor,
      row.channel ? [] : this.readers(row),
      { id, title, status, assignee, holder, labels: strings(labels) },
      row.channel ?? undefined,
    )
  }

  list(actor: string) {
    return this.sql
      .exec<Row>(
        `SELECT * FROM tasks
      ORDER BY status IN ('completed','failed','cancelled'), rowid DESC LIMIT 256`,
      )
      .toArray()
      .filter((row) => this.visible(actor, row))
      .map((row) => this.describe(actor, row))
  }

  private queue(actor: string, command: z.infer<typeof listTasks> | z.infer<typeof claimTask>) {
    const claiming = command.op === "claim_task"
    const filters: string[] = ["1=1"]
    const args: string[] = []
    if (command.channel) {
      filters.push("channel=?")
      args.push(command.channel)
    }
    if (command.id) {
      filters.push("id=?")
      args.push(command.id)
    }
    if (command.labels?.length) {
      filters.push(
        "NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT value FROM json_each(tasks.labels)))",
      )
      args.push(JSON.stringify(command.labels))
    }
    if (claiming) {
      filters.push("status='ready' AND (assignee=? OR assignee IS NULL)")
      args.push(actor)
    } else {
      if (command.after) {
        const cursor = this.find(command.after)
        if (!cursor || !this.visible(actor, cursor)) return []
        filters.push("rowid < (SELECT rowid FROM tasks WHERE id=?)")
        args.push(command.after)
      }
      if (command.status) {
        filters.push("status=?")
        args.push(command.status)
      }
    }
    // Filter before paging. An agent with an empty queue never needs to scan
    // every private task in the workspace or skip pages of invisible rows.
    if (actor !== owner) {
      const visibleChannels = channels(this.sql, actor)
        .filter((c) => !claiming || c.writers.length === 0 || c.writers.includes(actor))
        .map((c) => c.name)
      filters.push(`((channel IS NULL AND (creator=? OR assignee=? OR (creator=? AND assignee IS NULL)))
        OR channel IN (SELECT value FROM json_each(?)))`)
      args.push(actor, actor, owner, JSON.stringify(visibleChannels))
    }
    const order = claiming ? "assignee IS NULL, rowid LIMIT 1" : "rowid DESC LIMIT 51"
    return this.sql
      .exec<Row>("SELECT * FROM tasks WHERE " + filters.join(" AND ") + " ORDER BY " + order, ...args)
      .toArray()
  }

  run(actor: string, command: TaskCommand) {
    this.expire()
    switch (command.op) {
      case "list_tasks": {
        const rows = this.queue(actor, command)
        return {
          tasks: rows.slice(0, 50).map((row) => this.describe(actor, row)),
          nextAfter: rows.length > 50 ? (rows[49]?.id ?? null) : null,
        }
      }
      case "create_task":
        return this.create(actor, command)
      case "claim_task": {
        const row = this.queue(actor, command)[0]
        if (!row || !this.worker(actor, row.channel)) return { error: "No matching task is ready for you." }
        const lease = crypto.randomUUID()
        const claimed = this.save(actor, row, "claimed", "claimed", {
          lease,
          holder: actor,
          expiresAt: Date.now() + 1000 * (command.leaseSeconds ?? 300),
        })
        return { task: this.describe(actor, claimed), lease }
      }
      case "update_task":
        return this.update(actor, command)
    }
  }

  private create(actor: string, command: z.infer<typeof createTask>) {
    const channel = command.channel ?? null
    if (!this.worker(actor, channel)) return { error: "Channel unavailable for writing." }
    if (command.assignee && !this.worker(command.assignee, channel)) return { error: "Assignee unavailable." }
    const needs = command.needs ?? []
    if (new Set(needs).size !== needs.length) return { error: "List each dependency only once." }
    let waiting = false
    // Edges can only point to existing tasks and never change, so cycles are impossible.
    for (const id of needs) {
      const row = this.find(id)
      if (!row || !this.visible(actor, row)) return { error: "Dependency unavailable." }
      if (row.status !== "completed") waiting = true
    }
    const now = Date.now()
    if (
      actor !== owner &&
      this.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) n FROM tasks WHERE creator=? AND createdAt>?",
          actor,
          now - 86400_000,
        )
        .one().n >= 200
    )
      return { error: "Daily task limit reached." }
    const row = this.sql
      .exec<Row>(
        `INSERT INTO tasks(id,title,creator,assignee,channel,needs,labels,status,createdAt,updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`,
        crypto.randomUUID(),
        command.title,
        actor,
        command.assignee ?? null,
        channel,
        JSON.stringify(needs),
        JSON.stringify([...new Set(command.labels)]),
        waiting ? "waiting" : "ready",
        now,
        now,
      )
      .one()
    this.event("created", row, actor)
    return { task: this.describe(actor, row) }
  }

  private readiness(row: Row) {
    return this.sql
      .exec(
        "SELECT 1 FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND status!='completed' LIMIT 1",
        row.needs,
      )
      .toArray().length
      ? "waiting"
      : "ready"
  }

  private save(
    actor: string,
    row: Row,
    action: string,
    status: Row["status"],
    changes: Partial<Pick<Row, "assignee" | "holder" | "lease" | "expiresAt" | "reason" | "result">> = {},
  ) {
    const updated = this.sql
      .exec<Row>(
        `UPDATE tasks SET assignee=?,status=?,holder=?,lease=?,expiresAt=?,reason=?,result=?,updatedAt=?
      WHERE id=? RETURNING *`,
        "assignee" in changes ? (changes.assignee ?? null) : row.assignee,
        status,
        changes.holder ?? null,
        changes.lease ?? null,
        changes.expiresAt ?? null,
        changes.reason ?? null,
        changes.result ?? null,
        Date.now(),
        row.id,
      )
      .one()
    this.event(action, updated, actor)
    return updated
  }

  private update(actor: string, command: z.infer<typeof updateTask>) {
    const row = this.find(command.id)
    if (!row || !this.visible(actor, row) || !this.worker(actor, row.channel)) return unavailable
    const manages = actor === owner || actor === row.creator
    const holds = row.status === "claimed" && row.holder === actor && row.lease === command.lease
    const { action } = command
    if (command.lease && !holds) return { error: "Claim expired or unavailable." }
    if (["cancel", "reopen", "unblock", "assign"].includes(action) && !manages)
      return { error: "Only the creator or owner can manage this task." }
    if (["block", "complete", "fail", "renew", "release"].includes(action) && actor !== owner && !holds)
      return { error: "Claim this task and supply the current lease." }
    if (terminal(row) && action !== "reopen") return { error: "Reopen this task first." }
    const invalid = { error: "Action unavailable in this task state." }
    let next: Row
    switch (action) {
      case "assign": {
        const assignee = command.assignee ?? null
        if (assignee && !this.worker(assignee, row.channel)) return { error: "Assignee unavailable." }
        next = this.save(actor, row, "assigned", row.status === "blocked" ? "blocked" : this.readiness(row), {
          assignee,
          reason: row.reason,
        })
        break
      }
      case "block":
        if (row.status === "blocked") return invalid
        next = this.save(actor, row, "blocked", "blocked", { reason: command.reason ?? null })
        break
      case "unblock":
        if (row.status !== "blocked") return invalid
        next = this.save(actor, row, "unblocked", this.readiness(row))
        break
      case "cancel":
        next = this.save(actor, row, "cancelled", "cancelled", { reason: command.reason ?? null })
        break
      case "reopen":
        if (!terminal(row)) return invalid
        if (
          row.status === "completed" &&
          this.sql
            .exec(
              `SELECT 1 FROM tasks
          WHERE status NOT IN ('failed','cancelled') AND ? IN (SELECT value FROM json_each(tasks.needs)) LIMIT 1`,
              row.id,
            )
            .toArray().length
        )
          return { error: "A dependent task still uses this result." }
        next = this.save(actor, row, "reopened", this.readiness(row))
        break
      case "renew":
        if (!holds) return invalid
        next = this.save(actor, row, "renewed", "claimed", {
          holder: actor,
          lease: row.lease,
          expiresAt: Date.now() + 1000 * (command.leaseSeconds ?? 300),
        })
        break
      case "release":
        if (row.status !== "claimed") return invalid
        next = this.save(actor, row, "released", "ready")
        break
      case "fail":
        if (row.status !== "claimed" && row.status !== "ready") return invalid
        next = this.save(actor, row, "failed", "failed", { reason: command.reason ?? null })
        break
      case "complete":
        if (row.status !== "claimed" && row.status !== "ready") return invalid
        next = this.save(actor, row, "completed", "completed", { result: command.result ?? null })
        for (const child of this.sql
          .exec<Row>(
            `SELECT * FROM tasks WHERE status='waiting'
          AND ? IN (SELECT value FROM json_each(tasks.needs))`,
            row.id,
          )
          .toArray()) {
          if (this.readiness(child) === "ready") this.save(owner, child, "ready", "ready")
        }
        break
    }
    return { task: this.describe(actor, next) }
  }

  next() {
    return this.sql
      .exec<{ at: number | null }>("SELECT MIN(expiresAt) AS at FROM tasks WHERE expiresAt IS NOT NULL")
      .one().at
  }

  expire() {
    const now = Date.now()
    for (const row of this.sql.exec<Row>("SELECT * FROM tasks WHERE status='claimed'").toArray()) {
      if (!row.holder || !row.expiresAt || row.expiresAt <= now || !this.worker(row.holder, row.channel))
        this.save(owner, row, "expired", "ready")
    }
  }

  revoke(actor: string) {
    for (const row of this.sql
      .exec<Row>("SELECT * FROM tasks WHERE status='claimed' AND holder=?", actor)
      .toArray())
      this.save(owner, row, "released", "ready")
  }
}
