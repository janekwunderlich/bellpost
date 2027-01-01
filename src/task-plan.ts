import { z } from "zod"
import type { Sql } from "./sql"
import type { TaskInput } from "./task-contract"

export type Draft = {
  id: string
  title: string
  channel?: string
  assignee?: string
  labels?: string[]
  needs: string[]
  threadId?: string
}

// Resolve local keys before doing any writes. Forward references work without
// reordering the response or the queue. Existing tasks cannot point into a new plan.
export function plan(entries: TaskInput<"create_tasks">["tasks"]): { tasks: Draft[] } | { error: string } {
  const keys = new Map<string, string>()
  const items = entries.map((entry) => ({ entry, id: crypto.randomUUID() }))
  for (const { entry, id } of items) {
    if (!entry.key) continue
    if (keys.has(entry.key)) return { error: "Use a distinct key for each planned task." }
    keys.set(entry.key, id)
  }
  const tasks: Draft[] = []
  for (const { entry, id } of items) {
    const needs: string[] = []
    for (const need of entry.needs ?? []) {
      const key = typeof need === "string" ? need : keys.get(need.key)
      if (!key) return { error: "Unknown plan key." }
      needs.push(key)
    }
    tasks.push({ ...entry, id, needs })
  }
  const dependencies = new Map(tasks.map((row) => [row.id, row.needs]))
  const path = new Set<string>()
  const done = new Set<string>()
  // A batch has at most 100 items, which bounds the depth here.
  function cycle(id: string): boolean {
    if (done.has(id)) return false
    if (path.has(id)) return true
    path.add(id)
    if (dependencies.get(id)?.some(cycle)) return true
    path.delete(id)
    done.add(id)
    return false
  }
  return tasks.some((item) => cycle(item.id)) ? { error: "Task dependency cycle." } : { tasks }
}

// For an edit, existing tasks can form arbitrarily deep chains. Traverse
// iteratively and in batches, never placing a private dependency in an error.
export function introducesCycle(sql: Sql, id: string, needs: string[]) {
  let frontier = needs
  const seen = new Set<string>()
  while (frontier.length) {
    if (frontier.includes(id)) return true
    for (const key of frontier) seen.add(key)
    const next = new Set<string>()
    const rows = sql
      .exec<{ needs: string }>(
        "SELECT needs FROM tasks WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(frontier),
      )
      .toArray()
    for (const row of rows) {
      for (const key of z.array(z.string()).parse(JSON.parse(row.needs))) if (!seen.has(key)) next.add(key)
    }
    frontier = [...next]
  }
  return false
}
