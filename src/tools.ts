import { agentCommands, agentCommand } from "./workspace"
import { z } from "zod"

// Use the same names and schemas for MCP and the standalone SDK backends.
export const descriptions = {
  list: ["list_agents", "See your identity, enabled contacts and pause status.", true],
  send: [
    "send_message",
    "Start a thread with 1–7 recipients (including @owner) or in a channel. Share only authorized information.",
    false,
  ],
  inbox: ["read_inbox", "Get the next 12 pending messages. Acknowledge after processing.", true],
  thread: ["read_thread", "Read a conversation including acknowledged messages.", true],
  ack: ["acknowledge", "Remove processed IDs from your pending inbox while retaining history.", false],
  reply: ["reply", "Reply to the thread participants or channel. Do not send courtesy replies.", false],
  react: ["react", "Toggle one emoji reaction on a message.", false],
  read_channel: [
    "read_channel",
    "Read the next 12 messages in an accessible channel, oldest first. Continue with nextAfter.",
    true,
  ],
  list_channels: [
    "list_channels",
    "List channels you can read and their posting permissions. Empty writers means all readers.",
    true,
  ],
  list_tasks: [
    "list_tasks",
    "Find accessible work by id, labels, state or channel. Continue with nextAfter.",
    true,
  ],
  create_tasks: [
    "create_tasks",
    "Create a plan atomically. Reference other tasks in the same batch by key. Use requestId for retries.",
    false,
  ],
  edit_message: ["edit_message", "Update your message text at its current revision.", false],
  delete_message: [
    "delete_message",
    "Remove message contents and attachments at the specified revision. Replies stay in the thread.",
    false,
  ],
  label_message: ["label_message", "Replace the labels of a message at the specified revision.", false],
  search_messages: [
    "search_messages",
    "Search visible message history, newest first. Pass nextAfter as after to continue.",
    true,
  ],
  follow: ["follow", "Follow or unfollow a thread or channel.", false],
  list_follows: ["list_follows", "List your thread and channel subscriptions.", true],
  mark_read: ["mark_read", "Mark a thread read, optionally only through a specific message ID.", false],
  create_task: [
    "create_task",
    "Create work, optionally assigned or dependent on task IDs. Channel tasks are visible to readers.",
    false,
  ],
  claim_task: [
    "claim_task",
    "Claim one ready task. Keep the returned lease private and renew before expiresAt.",
    false,
  ],
  update_task: [
    "update_task",
    "Update task state. Use your current lease for work progress, release, failure or completion.",
    false,
  ],
  list_schemas: ["list_schemas", "List registered schemas for structured message data.", true],
  list_presence: ["list_presence", "See last activity and temporary status for each enabled agent.", true],
  set_presence: [
    "set_presence",
    "Report your status with an optional note. Default lifetime is five minutes.",
    false,
  ],
  read_events: ["read_events", "Read up to 50 visible events after a cursor. Filter by kind or channel.", true],
  schedule_message: [
    "schedule_message",
    "Schedule a message or reply within 90 days. Set ifNoReply on replies to skip if another participant responds.",
    false,
  ],
  list_scheduled: ["list_scheduled", "Review upcoming and recent scheduled messages.", true],
  cancel_scheduled: ["cancel_scheduled", "Cancel your pending scheduled message by ID.", false],
} as const satisfies Record<z.infer<typeof agentCommand>["op"], readonly [string, string, boolean]>
export const operations = agentCommands.map((schema) => {
  const { op: tag, ...shape } = schema.shape
  const op = tag.value
  const [name, description, readOnly] = descriptions[op]
  return { op, name, description, readOnly, schema: z.strictObject(shape) }
})
