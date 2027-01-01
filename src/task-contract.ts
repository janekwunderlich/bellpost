import { z } from "zod"
import { agentName } from "./channels"
import { owner } from "./sql"

const id = z.uuid()
const actor = z.union([agentName, z.literal(owner)])
const title = z.string().trim().min(1).max(240)
const labels = z.array(z.string().trim().min(1).max(64)).max(12)
const status = z.enum(["ready", "waiting", "claimed", "blocked", "completed", "failed", "cancelled"])
const leaseSeconds = z.number().int().min(1).max(3600).optional()
const requestId = z.string().min(1).max(128).optional()
const needs = z.array(id).max(16)
const channel = agentName.optional()
const key = z.string().trim().min(1).max(64)

export const taskSchema = z.strictObject({
  id,
  threadId: id,
  fixedAudience: z.boolean().optional(),
  title,
  creator: actor,
  channel: agentName.nullable(),
  assignee: agentName.nullable(),
  status,
  needs,
  labels,
  holder: actor.nullable(),
  expiresAt: z.number().nullable(),
  result: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type Task = z.infer<typeof taskSchema>

const listTasks = z.strictObject({
  op: z.literal("list_tasks"),
  id: id.optional(),
  threadId: id.optional(),
  channel,
  status: status.optional(),
  labels: labels.optional(),
  creator: actor.optional(),
  assignee: agentName.optional(),
  after: id.optional(),
})
const fields = {
  title,
  channel,
  assignee: agentName.optional(),
  labels: labels.optional(),
}
const createTask = z.strictObject({
  op: z.literal("create_task"),
  ...fields,
  title: title.optional().describe("Required unless adopting an existing thread."),
  threadId: id.optional().describe("Turn an existing conversation into a task without copying it."),
  needs: needs.optional(),
  requestId,
})
const createTasks = z.strictObject({
  op: z.literal("create_tasks"),
  tasks: z
    .array(
      z.strictObject({
        ...fields,
        key: key.optional(),
        needs: z
          .array(z.union([id, z.strictObject({ key })]))
          .max(16)
          .optional(),
      }),
    )
    .min(1)
    .max(100),
  requestId,
})
export const claimTask = z.strictObject({
  op: z.literal("claim_task"),
  id: id.optional(),
  channel,
  creator: actor.optional(),
  labels: labels.optional(),
  leaseSeconds,
  requestId,
})
const updateTask = z.strictObject({
  op: z.literal("update_task"),
  id,
  action: z.enum([
    "block",
    "unblock",
    "cancel",
    "reopen",
    "complete",
    "assign",
    "fail",
    "release",
    "renew",
    "needs",
    "labels",
  ]),
  lease: id.optional().describe("Use the lease returned by claim_task. Never put it in a message."),
  leaseSeconds,
  reason: z.string().trim().max(2000).optional(),
  result: z.string().trim().max(4000).optional(),
  assignee: agentName.nullable().optional(),
  needs: needs.optional(),
  labels: labels.optional(),
  requestId,
})
export const taskCommands = [listTasks, createTask, createTasks, claimTask, updateTask] as const
export type TaskCommand = z.infer<(typeof taskCommands)[number]>
export type TaskInput<Op extends TaskCommand["op"]> = Extract<TaskCommand, { op: Op }>
