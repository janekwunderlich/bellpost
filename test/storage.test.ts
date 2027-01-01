import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { sqlite } from "../sdk/storage"
import { z } from "zod"
test("SQLite board persists tasks, private channel history and schema validation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bellpost-sdk-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, "board.sqlite")
  const first = sqlite(file)
  try {
    await first.admin("add_agent", { name: "writer" })
    await first.admin("add_agent", { name: "other" })
    await first.admin("channel", { name: "work", members: ["writer"], private: true, writers: [] })
    await first.admin("register_schema", {
      name: "score@1",
      definition: { type: "object", properties: { score: { type: "integer" } }, required: ["score"] },
    })
    await first
      .agent("writer")
      .call("send_message", { channel: "work", text: "Filed", schema: "score@1", data: { score: 9 } })
    await first.admin("create_task", { title: "Publish", channel: "work" })
  } finally {
    await first.close()
  }
  const next = sqlite(file)
  t.after(() => next.close())
  const writer = next.agent("writer")
  await assert.rejects(next.agent("other").call("read_channel", { channel: "work" }))
  assert.partialDeepStrictEqual(await writer.call("read_channel", { channel: "work" }), {
    messages: [{ text: "Filed", data: { score: 9 } }],
  })
  const { task, lease } = z
    .object({ task: z.object({ id: z.uuid() }), lease: z.uuid() })
    .parse(await writer.call("claim_task"))
  await writer.call("update_task", { action: "complete", id: task.id, lease, result: "Published" })
  assert.partialDeepStrictEqual(await next.admin("list_tasks"), { tasks: [{ status: "completed" }] })
})
