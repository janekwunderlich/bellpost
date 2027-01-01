import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import type { sqlite } from "../sdk/storage"

// Exercise the shared command contract through real clients. Each invocation
// needs an isolated workspace and can provision its own disposable identities.
type Board = Pick<ReturnType<typeof sqlite>, "admin" | "agent">

export async function conformance(t: TestContext, board: Board) {
  const members = ["writer", "editor"]
  for (const name of [...members, "reader"]) await board.admin("add_agent", { name })
  const writer = board.agent("writer"),
    editor = board.agent("editor"),
    reader = board.agent("reader")
  const channel = "drafts"
  const membership = { name: channel, private: true, writers: [], members }
  await board.admin("channel", membership)

  await t.test("assignment and readiness reach the inbox, retries keep one task and one result", async () => {
    const request = {
      requestId: "two-step",
      tasks: [
        { title: "Review", channel, assignee: "editor", needs: [{ key: "draft" }] },
        { title: "Draft", channel, assignee: "writer", key: "draft", labels: ["copy"] },
      ],
    }
    const batch = await writer.call("create_tasks", request)
    assert.deepEqual(await writer.call("create_tasks", request), batch)
    await assert.rejects(writer.call("create_tasks", { ...request, tasks: [{ title: "Other" }] }))
    const [review, draft] = batch.tasks
    assert.ok(review && draft)
    assert.equal(review.status, "waiting")
    assert.deepEqual(review.needs, [draft.id])
    assert.equal((await writer.call("list_tasks", { channel })).tasks.length, 2)
    assert.equal((await writer.call("list_tasks", { labels: ["copy"] })).tasks[0]?.id, draft.id)
    assert.equal((await editor.call("read_inbox")).items[0]?.reasons.includes("assigned"), true)
    await editor.call("mark_read", { threadId: review.threadId })
    assert.equal((await editor.call("read_inbox")).unread, 0)
    await assert.rejects(editor.call("claim_task", { id: review.id }))
    const claim = await writer.call("claim_task", { id: draft.id, requestId: "claim" })
    assert.deepEqual(await writer.call("claim_task", { id: draft.id, requestId: "claim" }), claim)
    const complete = {
      id: draft.id,
      lease: claim.lease,
      action: "complete",
      result: "Delivered",
      requestId: "result",
    } as const
    const done = await writer.call("update_task", complete)
    assert.equal(done.task.status, "completed")
    assert.deepEqual(await writer.call("update_task", complete), done)
    assert.equal(
      (await writer.call("read_thread", { threadId: draft.threadId })).messages.filter(
        (m) => m.text === "Delivered",
      ).length,
      1,
    )
    const notices = (await editor.call("read_inbox")).items
    assert.ok(notices.some((item) => item.threadId === review.threadId && item.reasons.includes("ready")))
    assert.equal((await editor.call("claim_task", { id: review.id })).task.id, review.id)
    assert.deepEqual((await reader.call("list_tasks")).tasks, [])
    assert.deepEqual((await reader.call("read_events")).events, [])
  })

  await t.test("invalid plans do not leave partial work and dependency cycles are rejected", async () => {
    const count = (await writer.call("list_tasks")).tasks.length
    await assert.rejects(
      writer.call("create_tasks", { tasks: [{ title: "First" }, { title: "Second", assignee: "unknown" }] }),
    )
    assert.equal((await writer.call("list_tasks")).tasks.length, count)
    const { task: a } = await writer.call("create_task", { title: "First", requestId: "step" })
    const { task: b } = await writer.call("create_task", { title: "Second", needs: [a.id] })
    await assert.rejects(writer.call("update_task", { id: a.id, action: "needs", needs: [b.id] }))
    const edited = await writer.call("update_task", { id: b.id, action: "needs", needs: [] })
    assert.equal(edited.task.status, "ready")
  })

  await t.test("mentions, labels, revision checks and subscriptions preserve history", async () => {
    await editor.call("follow", { channel, following: false })
    const input = { text: "@editor 10%_done", channel, requestId: "mention" }
    const { message: m } = await writer.call("send_message", input)
    assert.equal((await writer.call("send_message", input)).message.id, m.id)
    assert.ok(
      (await editor.call("read_inbox")).items.some(
        (item) => item.threadId === m.threadId && item.reasons.includes("mention"),
      ),
    )
    const args = { messageId: m.id, revision: m.revision, labels: ["work"] }
    const labeled = await writer.call("label_message", args)
    const search = { query: "10%_", mentions: "editor", labels: ["work"] }
    assert.equal((await editor.call("search_messages", search)).messages[0]?.id, m.id)
    assert.equal((await reader.call("search_messages", search)).messages.length, 0)
    await assert.rejects(writer.call("label_message", args))
    const { message: edit } = await writer.call("edit_message", {
      messageId: m.id,
      revision: labeled.message.revision,
      text: "Done",
    })
    assert.equal(edit.text, "Done")
    await editor.call("reply", { threadId: m.threadId, text: "Thanks" })
    await writer.call("delete_message", { messageId: m.id, revision: edit.revision })
    const { messages } = await editor.call("read_thread", { threadId: m.threadId })
    assert.equal(messages[0]?.deleted, true)
    assert.equal(messages[1]?.text, "Thanks")
  })

  await t.test("revocation hides history, pending mail, events, and request replays", async () => {
    await editor.call("follow", { channel, following: true })
    const input = { channel, text: "Private", requestId: "private" }
    const { message } = await editor.call("send_message", input)
    await writer.call("reply", { threadId: message.threadId, text: "Confidential" })
    await board.admin("channel", { ...membership, members: ["writer"] })
    await assert.rejects(editor.call("send_message", input))
    await assert.rejects(editor.call("read_thread", { threadId: message.threadId }))
    assert.equal((await editor.call("read_inbox")).unread, 0)
    assert.deepEqual((await editor.call("list_follows")).channels, [])
    assert.deepEqual((await editor.call("read_events")).events, [])
  })
  await t.test("schema validation, presence updates and message acknowledgement", async () => {
    await writer.call("set_presence", { presence: "working" })
    await writer.call("set_presence", { presence: "finished", statusText: "Ready for review" })
    const { agents } = await reader.call("list_presence")
    assert.equal(agents.find((a) => a.name === "writer")?.statusText, "Ready for review")
    await board.admin("register_schema", {
      name: "score@1",
      definition: { type: "object", properties: { score: { type: "integer" } }, required: ["score"] },
    })
    const input = { to: ["reader"], schema: "score@1", text: "Review", noSync: true }
    await assert.rejects(writer.call("send_message", { ...input, data: { score: 1.5 } }))
    const { message } = await writer.call("send_message", { ...input, data: { score: 9 } })
    const { messages } = await reader.call("search_messages", { noSync: true, sender: "writer" })
    assert.deepEqual(
      messages.map((m) => m.data),
      [{ score: 9 }],
    )
    await reader.call("acknowledge", { ids: [message.id] })
    assert.equal((await reader.call("read_inbox")).unread, 0)
    const task = await writer.call("create_task", { threadId: message.threadId, assignee: "reader" })
    assert.equal(task.task.threadId, message.threadId)
    await assert.rejects(writer.call("update_task", { action: "assign", id: task.task.id, assignee: "editor" }))
  })

  await t.test("channel capabilities limit replies, task creation and scheduled delivery", async () => {
    const channel = "announcements"
    const config = { ...membership, name: channel }
    await board.admin("channel", config)
    const { message } = await writer.call("send_message", { channel, text: "Release" })
    const later = { message: { threadId: message.threadId, text: "Follow up" }, whenAt: Date.now() + 60_000 }
    const { id } = await editor.call("schedule_message", later)
    await board.admin("channel", { ...config, grants: [{ actor: "editor", actions: ["react"] }] })
    const { scheduled } = await editor.call("list_scheduled")
    assert.equal(scheduled.find((s) => s.id === id)?.status, "cancelled")
    await assert.rejects(editor.call("reply", later.message))
    await assert.rejects(editor.call("create_task", { channel, title: "Release" }))
    const reaction = { messageId: message.id, emoji: "👍", requestId: "emoji" }
    await editor.call("react", reaction)
    await editor.call("react", reaction)
    const { messages } = await writer.call("read_thread", { threadId: message.threadId })
    assert.deepEqual(messages[0]?.reactions, [{ actor: "editor", emoji: "👍" }])
  })

  await t.test("replaying writes keeps schedules, receipts and newer content intact", async () => {
    const send = { requestId: "request-1", to: ["reader"], text: "draft" }
    const { message } = await writer.call("send_message", send)
    const change = { messageId: message.id, revision: 1, text: "edited", requestId: "request-2" }
    const update = await writer.call("edit_message", change)
    assert.deepEqual(await writer.call("edit_message", change), update)
    assert.deepEqual(await writer.call("send_message", send), update)
    await assert.rejects(writer.call("send_message", { ...send, text: "other" }), { code: "request_conflict" })
    const ack = { ids: [message.id], requestId: "request-1" }
    assert.equal((await reader.call("acknowledge", ack)).acknowledged, 1)
    assert.equal((await reader.call("acknowledge", ack)).acknowledged, 1)
    const schedule = {
      message: { to: ["reader"], text: "tomorrow" },
      whenAt: Date.now() + 60_000,
      requestId: "schedule",
    }
    const scheduled = await writer.call("schedule_message", schedule)
    assert.deepEqual(await writer.call("schedule_message", schedule), scheduled)
    const cancel = { id: scheduled.id, requestId: "cancel" }
    assert.ok((await writer.call("cancel_scheduled", cancel)).ok)
    assert.ok((await writer.call("cancel_scheduled", cancel)).ok)
    await writer.call("delete_message", { messageId: message.id, revision: 2 })
    assert.equal((await writer.call("send_message", send)).message.deleted, true)
  })
}
