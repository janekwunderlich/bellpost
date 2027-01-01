import { sha256 } from "@noble/hashes/sha2.js"
import { z } from "zod"
import { hex } from "./tokens"
import type { Sql } from "./sql"
import type { Tasks } from "./tasks"
import { replayMessage } from "./messages"

export const requestId = z.string().min(1).max(128).optional()
type ResponseData = Record<string, unknown>
const reference = z.object({ id: z.string() })
const receipt = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), id: z.number() }),
  z.object({ kind: z.literal("task"), id: z.string(), lease: z.string().optional() }),
  z.object({ kind: z.literal("batch"), ids: z.array(z.string()) }),
  z.object({ kind: z.literal("result"), value: z.record(z.string(), z.unknown()) }),
])

// Fingerprint the validated command. Object member order is irrelevant, array order matters.
export function fingerprint(input: unknown) {
  const canonical = JSON.stringify(input, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  )
  return hex(sha256(new TextEncoder().encode(canonical)))
}

function compact(result: ResponseData): z.infer<typeof receipt> {
  if (result.message) return { kind: "message", id: z.object({ id: z.number() }).parse(result.message).id }
  if (result.task)
    return {
      kind: "task",
      id: reference.parse(result.task).id,
      lease: z.string().optional().parse(result.lease),
    }
  if (result.tasks)
    return {
      kind: "batch",
      ids: reference
        .array()
        .parse(result.tasks)
        .map((t) => t.id),
    }
  return { kind: "result", value: result }
}

// Store references, never a second copy of message contents or private task history.
// Run inside the workspace write transaction. Replays re-check current visibility.
export function once(
  sql: Sql,
  tasks: Tasks,
  actor: string,
  input: { requestId?: string; op: string },
  run: () => ResponseData,
): ResponseData {
  const key = input.requestId
  if (!key) return run()
  const digest = fingerprint(input)
  const previous = sql
    .exec<{ digest: string; result: string }>(
      "SELECT digest,result FROM receipts WHERE actor=? AND key=?",
      actor,
      key,
    )
    .toArray()[0]
  if (previous) {
    if (previous.digest !== digest)
      return { error: "That requestId was already used for another command.", code: "request_conflict" }
    const saved = receipt.parse(JSON.parse(previous.result))
    switch (saved.kind) {
      case "message":
        return replayMessage(sql, actor, saved.id)
      case "task":
        return tasks.replayTask(actor, saved.id, saved.lease)
      case "batch": {
        const current = saved.ids.map((id) => tasks.replayTask(actor, id))
        if (current.some((row) => "error" in row)) return { error: "Batch contains an unavailable task." }
        return { tasks: current.map((row) => ("task" in row ? row.task : null)) }
      }
      case "result":
        return saved.value
    }
  }
  const result = run()
  if (!result.error)
    sql.exec(
      "INSERT INTO receipts(actor,key,digest,result,createdAt) VALUES(?,?,?,?,?)",
      actor,
      key,
      digest,
      JSON.stringify(compact(result)),
      Date.now(),
    )
  return result
}
