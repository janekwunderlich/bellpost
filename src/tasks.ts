import { z } from "zod"
import { record } from "./activity"
import { canRead, canWrite, canPerform, channels } from "./channels"
import { owner, type Sql } from "./sql"
import { type Task, type TaskCommand, type TaskInput } from "./task-contract"
import {
  type Link,
  adoption,
  announce,
  linkTask,
  migrateThreads,
  reassignThread,
  syncPublicThreads,
  taskReaders,
} from "./task-threads"
import { type Draft, introducesCycle, plan } from "./task-plan"
import type { Delivery } from "./messages"
export { taskSchema, taskCommands, type TaskCommand, type Task } from "./task-contract"

type Stored = Omit<Task, "threadId" | "fixedAudience" | "needs" | "labels"> & {
  needs: string
  labels: string
  lease: string | null
}
type Row = Stored & Link
const linked = "SELECT tasks.*,tt.threadId,tt.adopted FROM tasks JOIN task_threads tt ON tt.taskId=tasks.id"
const terminal = (row: Row) => ["completed", "failed", "cancelled"].includes(row.status)
const unavailable = { error: "Task unavailable." }
const strings = (value: string) => z.array(z.string()).parse(JSON.parse(value))

// Room wraps each mutation and its activity records in one synchronous transaction.
export class Tasks {
  constructor(
    private readonly sql: Sql,
    private readonly delivery: Delivery,
  ) {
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
    migrateThreads(sql)
  }

  syncPublicThreads() {
    syncPublicThreads(this.sql)
  }

  private find(id: string) {
    return this.sql.exec<Row>(linked + " WHERE tasks.id=?", id).toArray()[0]
  }

  replayTask(actor: string, id: string, lease?: string) {
    const row = this.find(id)
    if (!row || !this.visible(actor, row)) return unavailable
    if (
      lease &&
      (row.lease !== lease ||
        row.holder !== actor ||
        !row.expiresAt ||
        row.expiresAt <= Date.now() ||
        !this.worker(actor, row.channel))
    )
      return { error: "Claim expired or unavailable." }
    return { task: this.describe(actor, row), ...(lease ? { lease } : {}) }
  }

  private visible(actor: string, row: Row) {
    if (actor === owner) return true
    if (row.channel) return canRead(this.sql, actor, row.channel)
    const readers = taskReaders(row)
    return readers.includes("*") || readers.includes(actor)
  }

  private worker(actor: string, channel: string | null) {
    if (actor === owner) return !channel || canWrite(this.sql, actor, channel)
    if (
      actor.startsWith("@") ||
      !this.sql.exec("SELECT 1 FROM agents WHERE name=? AND enabled=1", actor).toArray().length
    )
      return false
    return !channel || canPerform(this.sql, actor, channel, "tasks")
  }

  private describe(actor: string, row: Row): Task {
    const { lease: _lease, adopted, needs, labels, ...task } = row
    // A reviewer can depend on another worker's private task without seeing its ID or contents.
    const visibleNeeds = strings(needs).filter((id) => {
      if (actor === owner) return true
      const dependency = this.find(id)
      return dependency && this.visible(actor, dependency)
    })
    return {
      ...task,
      ...(adopted && !row.channel ? { fixedAudience: true } : {}),
      needs: visibleNeeds,
      labels: strings(labels),
    }
  }

  private event(action: string, row: Row, actor: string) {
    const { id, title, status, assignee, holder, labels } = row
    record(
      this.sql,
      "task." + action,
      actor,
      row.channel ? [] : taskReaders(row),
      { id, threadId: row.threadId, title, status, assignee, holder, labels: strings(labels) },
      row.channel ?? undefined,
    )
  }

  list(actor: string) {
    return this.sql
      .exec<Row>(linked + " ORDER BY status IN ('completed','failed','cancelled'), tasks.rowid DESC LIMIT 256")
      .toArray()
      .filter((row) => this.visible(actor, row))
      .map((row) => this.describe(actor, row))
  }

  private queue(actor: string, command: TaskInput<"list_tasks" | "claim_task">) {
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
    if (command.creator) {
      filters.push("creator=?")
      args.push(command.creator)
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
      if (command.threadId) {
        filters.push("tt.threadId=?")
        args.push(command.threadId)
      }
      if (command.assignee) {
        filters.push("assignee=?")
        args.push(command.assignee)
      }
      if (command.after) {
        const cursor = this.find(command.after)
        if (!cursor || !this.visible(actor, cursor)) return []
        filters.push("tasks.rowid < (SELECT rowid FROM tasks WHERE id=?)")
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
        .filter((c) => !claiming || canPerform(this.sql, actor, c.name, "tasks"))
        .map((c) => c.name)
      filters.push(`((channel IS NULL AND (creator=? OR assignee=? OR (creator=? AND assignee IS NULL)))
        OR channel IN (SELECT value FROM json_each(?)))`)
      args.push(actor, actor, owner, JSON.stringify(visibleChannels))
    }
    const order = claiming ? "assignee IS NULL, tasks.rowid LIMIT 1" : "tasks.rowid DESC LIMIT 51"
    return this.sql
      .exec<Row>(linked + " WHERE " + filters.join(" AND ") + " ORDER BY " + order, ...args)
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
      case "create_tasks": {
        const batch = plan(command.tasks)
        if ("error" in batch) return batch
        return this.insert(actor, batch.tasks)
      }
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

  private create(actor: string, command: TaskInput<"create_task">) {
    let { title, channel } = command
    if (command.threadId) {
      const existing = adoption(this.sql, actor, command.threadId, command.assignee ?? null)
      if ("error" in existing) return { error: existing.error }
      if (channel && channel !== existing.channel) return { error: "Use the thread's original channel." }
      channel = existing.channel ?? undefined
      title ??= existing.title
    }
    if (!title) return { error: "Provide a title or thread." }
    const result = this.insert(actor, [
      { ...command, id: crypto.randomUUID(), title, channel, needs: command.needs ?? [] },
    ])
    if ("error" in result) return result
    const task = result.tasks[0]
    if (!task) throw new Error("Missing task after insertion")
    return { task }
  }

  private checkNeeds(
    actor: string,
    needs: string[],
    planned?: Set<string>,
  ): "ready" | "waiting" | { error: string } {
    if (new Set(needs).size !== needs.length) return { error: "List each dependency only once." }
    let waiting = false
    for (const id of needs) {
      if (planned?.has(id)) {
        waiting = true
        continue
      }
      const row = this.find(id)
      if (!row || !this.visible(actor, row)) return { error: "Dependency unavailable." }
      if (row.status !== "completed") waiting = true
    }
    return waiting ? "waiting" : "ready"
  }

  private insert(actor: string, drafts: Draft[]): { tasks: Task[] } | { error: string } {
    const now = Date.now()
    if (
      actor !== owner &&
      this.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) n FROM tasks WHERE creator=? AND createdAt>?",
          actor,
          now - 86400_000,
        )
        .one().n +
        drafts.length >
        200
    )
      return { error: "Daily task limit reached." }

    // Validate the complete plan before the first write. An unexpected DB
    // error throws through the workspace transaction, rolling back every row.
    const ids = new Set(drafts.map((d) => d.id))
    const prepared = []
    for (const draft of drafts) {
      const channel = draft.channel ?? null
      if (!this.worker(actor, channel)) return { error: "Channel unavailable for writing." }
      if (draft.assignee && !this.worker(draft.assignee, channel)) return { error: "Assignee unavailable." }
      const status = this.checkNeeds(actor, draft.needs, ids)
      if (typeof status !== "string") return status
      prepared.push({ draft, status })
    }
    const rows: Row[] = []
    for (const { draft, status } of prepared) {
      const row = this.sql
        .exec<Stored>(
          `INSERT INTO tasks(id,title,creator,assignee,channel,needs,labels,status,createdAt,updatedAt)
         VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`,
          draft.id,
          draft.title,
          actor,
          draft.assignee ?? null,
          draft.channel ?? null,
          JSON.stringify(draft.needs),
          JSON.stringify([...new Set(draft.labels)]),
          status,
          now,
          now,
        )
        .one()
      rows.push({ ...row, ...linkTask(this.sql, row, draft.threadId) })
    }
    for (const row of rows) {
      this.event("created", row, actor)
      if (row.assignee) announce(this.sql, this.delivery, row, "assigned")
    }
    return { tasks: rows.map((row) => this.describe(actor, row)) }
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
    changes: Partial<
      Pick<Row, "assignee" | "holder" | "lease" | "expiresAt" | "reason" | "result" | "needs" | "labels">
    > = {},
  ) {
    const saved = this.sql
      .exec<Stored>(
        `UPDATE tasks SET assignee=?,status=?,holder=?,lease=?,expiresAt=?,reason=?,result=?,needs=?,labels=?,updatedAt=?
      WHERE id=? RETURNING *`,
        "assignee" in changes ? (changes.assignee ?? null) : row.assignee,
        status,
        changes.holder ?? null,
        changes.lease ?? null,
        changes.expiresAt ?? null,
        changes.reason ?? null,
        changes.result ?? null,
        changes.needs ?? row.needs,
        changes.labels ?? row.labels,
        Date.now(),
        row.id,
      )
      .one()
    const updated = { ...saved, threadId: row.threadId, adopted: row.adopted }
    if (updated.assignee !== row.assignee) reassignThread(this.sql, this.delivery, updated)
    this.event(action, updated, actor)
    if (updated.assignee && updated.assignee !== row.assignee)
      announce(this.sql, this.delivery, updated, "assigned")
    if (updated.status === "ready" && row.status !== "ready") {
      if (action !== "ready") this.event("ready", updated, actor)
      announce(this.sql, this.delivery, updated, "ready")
    }
    const text =
      action === "completed"
        ? updated.result
        : ["cancelled", "failed", "blocked"].includes(action)
          ? updated.reason
          : null
    if (text) announce(this.sql, this.delivery, updated, "result", { actor, text })
    return updated
  }

  private update(actor: string, command: TaskInput<"update_task">) {
    const row = this.find(command.id)
    if (!row || !this.visible(actor, row) || !this.worker(actor, row.channel)) return unavailable
    const manages = actor === owner || actor === row.creator
    const holds = row.status === "claimed" && row.holder === actor && row.lease === command.lease
    const { action } = command
    if (command.lease && !holds) return { error: "Claim expired or unavailable." }
    if (["cancel", "reopen", "unblock", "assign", "needs", "labels"].includes(action) && !manages)
      return { error: "Only the creator or owner can manage this task." }
    if (["block", "complete", "fail", "renew", "release"].includes(action) && actor !== owner && !holds)
      return { error: "Claim this task and supply the current lease." }
    if (terminal(row) && action !== "reopen") return { error: "Reopen this task first." }
    const invalid = { error: "Action unavailable in this task state." }
    let next: Row
    switch (action) {
      case "needs": {
        if (row.status === "claimed" || !command.needs) return invalid
        const status = this.checkNeeds(actor, command.needs)
        if (typeof status !== "string") return status
        if (introducesCycle(this.sql, row.id, command.needs)) return { error: "Task dependency cycle." }
        next = this.save(actor, row, "needs_changed", row.status === "blocked" ? "blocked" : status, {
          needs: JSON.stringify(command.needs),
          reason: row.reason,
        })
        break
      }
      case "labels": {
        if (!command.labels) return invalid
        next = this.save(actor, row, "labels_changed", row.status, {
          labels: JSON.stringify([...new Set(command.labels)]),
          holder: row.holder,
          lease: row.lease,
          expiresAt: row.expiresAt,
          reason: row.reason,
        })
        break
      }
      case "assign": {
        if (command.assignee === undefined) return { error: "Choose an assignee or explicitly pass null." }
        const assignee = command.assignee
        if (!row.channel && row.adopted && assignee !== row.assignee)
          return { error: "Direct conversation membership is fixed." }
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
            linked + " WHERE status='waiting' AND ? IN (SELECT value FROM json_each(tasks.needs))",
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
    for (const row of this.sql.exec<Row>(linked + " WHERE status='claimed'").toArray()) {
      if (!row.holder || !row.expiresAt || row.expiresAt <= now || !this.worker(row.holder, row.channel))
        this.save(owner, row, "expired", "ready")
    }
  }

  revoke(actor: string) {
    for (const row of this.sql.exec<Row>(linked + " WHERE status='claimed' AND holder=?", actor).toArray())
      this.save(owner, row, "released", "ready")
  }
}
