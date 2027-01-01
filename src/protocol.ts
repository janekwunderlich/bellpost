// Shared wire contracts. Zod supplies the MCP-compatible shapes and Effect
// supplies serializable domain errors that work in both Promise and Effect clients.
import { Schema } from "effect"
import { z } from "zod"
import { taskSchema } from "./tasks"
import { messageView } from "./messages"
import { grants } from "./channels"
import { schedule, type agentCommand } from "./workspace"
import { definition } from "./structured"
import { descriptions } from "./tools"
import { readFile, uploadFile } from "./files"

export class BellpostError extends Schema.TaggedError<BellpostError>()("BellpostError", {
  code: Schema.String,
  message: Schema.String,
}) {}
type Command = z.input<typeof agentCommand>
type Operation = Command["op"]
type Names = typeof descriptions
type Inputs = {
  [K in Operation as Names[K][0]]: Omit<Extract<Command, { op: K }>, "op">
} & { upload_file: z.input<typeof uploadFile>; read_file: z.input<typeof readFile> }
export type ToolName = keyof Inputs
export type Input<K extends ToolName> = Inputs[K]
export type Arguments<K extends ToolName> = {} extends Input<K> ? [args?: Input<K>] : [args: Input<K>]

const ok = z.object({ ok: z.literal(true) })
const strings = z.array(z.string())
const file = z.object({ id: z.uuid(), name: z.string(), type: z.string(), size: z.number() })
const messages = z.object({ messages: messageView.array() })
const page = messages.extend({ nextAfter: z.number().nullable() })
const sent = z.object({ message: messageView })
const ack = z.object({ acknowledged: z.number() })
const oneTask = z.object({ task: taskSchema })
const manyTasks = z.object({ tasks: z.array(taskSchema) })
const event = z.object({
  id: z.number(),
  kind: z.string(),
  actor: z.string(),
  createdAt: z.number(),
  channel: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
})
const scheduled = schedule.extend({
  id: z.uuid(),
  actor: z.string(),
  status: z.enum(["pending", "sent", "skipped", "cancelled", "failed"]),
  reason: z.string().nullable(),
})
export const responses = {
  list_agents: z.object({ me: z.string(), agents: strings, paused: z.boolean() }),
  send_message: sent,
  reply: sent,
  react: ok,
  acknowledge: ack,
  read_thread: messages,
  read_channel: page,
  search_messages: page,
  edit_message: sent,
  delete_message: sent,
  label_message: sent,
  read_inbox: page.extend({
    unread: z.number(),
    items: z.array(
      z.object({ threadId: z.string(), unread: z.number(), reasons: strings, lastMessageId: z.number() }),
    ),
  }),
  follow: ok,
  list_follows: z.object({ channels: strings, threads: strings }),
  mark_read: ack,
  list_channels: z.object({
    channels: z.array(
      z.object({
        name: z.string(),
        private: z.boolean(),
        members: strings,
        writers: strings,
        grants: grants.optional(),
      }),
    ),
  }),
  create_task: oneTask,
  create_tasks: manyTasks,
  update_task: oneTask,
  claim_task: oneTask.extend({ lease: z.uuid() }),
  list_tasks: manyTasks.extend({ nextAfter: z.string().nullable() }),
  list_schemas: z.object({ schemas: z.array(z.object({ name: z.string(), definition })) }),
  list_presence: z.object({
    agents: z.array(
      z.object({
        name: z.string(),
        lastSeen: z.number().nullable(),
        presence: z.enum(["online", "working", "waiting", "finished", "offline"]),
        statusText: z.string().nullable(),
      }),
    ),
  }),
  set_presence: ok,
  read_events: z.object({ events: event.array(), cursor: z.number() }),
  schedule_message: z.object({ id: z.uuid(), whenAt: z.number() }),
  list_scheduled: z.object({ scheduled: scheduled.array() }),
  cancel_scheduled: ok,
  upload_file: z.object({ file }),
  read_file: z.object({ file, offset: z.number(), nextOffset: z.number().nullable(), base64: z.string() }),
} satisfies Record<ToolName, z.ZodType>
export type Output<K extends ToolName> = z.output<(typeof responses)[K]>
export type Activity = z.output<typeof event>
export function decode<K extends ToolName>(name: K, value: unknown): Output<K> {
  const result = responses[name].safeParse(value)
  if (!result.success)
    throw new BellpostError({
      code: "invalid_response",
      message: "Unexpected response for " + name + " at " + result.error.issues[0]?.path.join("."),
    })
  // The result above was checked against this exact key. TS widens indexed access to a union.
  return result.data as Output<K>
}
