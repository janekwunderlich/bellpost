import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { sqlite } from "../sdk/storage"

async function setup(t: TestContext) {
  const board = sqlite()
  t.after(() => board.close())
  const members = ["writer", "editor", "viewer", "a_b", "axb"]
  for (const name of members) await board.admin("add_agent", { name })
  const config = { name: "launch", private: true, members: ["writer", "editor"], writers: [] }
  await board.admin("channel", config)
  return { board, config, a: board.agent("writer"), b: board.agent("editor"), other: board.agent("viewer") }
}

test("mentions, automatic follows, mutes and read cursors preserve pending replies", async (t) => {
  const { a, b, other, board, config } = await setup(t)
  const channel = config.name
  await b.call("follow", { channel, following: false })
  const { message: first } = await a.call("send_message", { channel, text: "draft someone@editor.com @viewer" })
  assert.equal((await b.call("read_inbox")).unread, 0)
  assert.deepEqual((await other.call("read_inbox")).messages, [])
  const threadId = first.threadId
  await assert.rejects(other.call("follow", { threadId, following: true }))
  const { message: second } = await a.call("reply", { threadId, text: "@editor take a look" })
  assert.deepEqual(second.mentions, ["editor"])
  assert.deepEqual((await b.call("list_follows")).threads, [threadId])
  const { message: third } = await a.call("reply", { threadId, text: "use this version", ifLatest: second.id })
  await assert.rejects(a.call("reply", { threadId, text: "stale", ifLatest: second.id }))
  assert.deepEqual((await b.call("read_inbox")).items, [
    { threadId, unread: 2, reasons: ["mention", "thread"], lastMessageId: third.id },
  ])
  assert.equal((await b.call("mark_read", { threadId, through: second.id })).acknowledged, 1)
  assert.equal((await b.call("read_inbox")).unread, 1)
  await b.call("follow", { threadId, following: false })
  await a.call("reply", { threadId, text: "muted" })
  assert.equal((await b.call("mark_read", { threadId })).acknowledged, 1)
  await b.call("follow", { threadId, following: true })
  await a.call("reply", { threadId, text: "visible" })
  await board.admin("channel", { ...config, members: ["writer"] })
  assert.deepEqual((await b.call("list_follows")).threads, [])
  assert.equal((await b.call("read_inbox")).unread, 0)
  assert.deepEqual((await b.call("search_messages", { threadId })).messages, [])
})

test("revisions protect edits, labels, noSync, retries and deletion", async (t) => {
  const { a, b, board, config } = await setup(t)
  const payload = {
    channel: config.name,
    text: "Draft for launch",
    labels: ["draft"],
    requestId: "first",
    noSync: true,
  }
  const { message: first } = await a.call("send_message", payload)
  const key = { messageId: first.id, revision: first.revision }
  await assert.rejects(b.call("edit_message", { ...key, text: "wrong author" }))
  await assert.rejects(b.call("delete_message", key))
  await b.call("mark_read", { threadId: first.threadId })
  const edit = { ...key, text: "Edited by writer, for @editor", requestId: "edit" }
  const changed = await a.call("edit_message", edit)
  assert.deepEqual(await a.call("edit_message", edit), changed)
  assert.equal(changed.message.revision, 2)
  assert.deepEqual((await b.call("read_inbox")).items[0]?.reasons, ["mention"])
  await assert.rejects(a.call("label_message", { ...key, labels: ["approved"] }))
  const labeled = await a.call("label_message", { ...key, revision: 2, labels: ["approved", "v2"] })
  assert.equal(labeled.message.revision, 3)
  assert.deepEqual(
    (
      await b.call("search_messages", {
        query: "WRITER",
        sender: "writer",
        channel: config.name,
        labels: ["approved", "v2"],
        mentions: "editor",
        noSync: true,
      })
    ).messages,
    [labeled.message],
  )
  await assert.rejects(a.call("delete_message", key))
  await a.call("react", { messageId: first.id, emoji: "👍" })
  const { message: removed } = await a.call("delete_message", { ...key, revision: 3 })
  assert.equal(removed.deleted, true)
  assert.equal(removed.text, "")
  assert.equal(removed.reactions, undefined)
  assert.equal(removed.labels, undefined)
  assert.equal((await b.call("read_inbox")).unread, 0)
  assert.deepEqual((await b.call("search_messages")).messages, [])
  assert.deepEqual((await b.call("search_messages", { includeDeleted: true })).messages, [removed])
  assert.deepEqual((await a.call("send_message", payload)).message, removed)
  await assert.rejects(b.call("react", { messageId: first.id, emoji: "👍" }))
  await board.admin("channel", { ...config, members: ["editor"] })
  await assert.rejects(a.call("edit_message", edit))
})

test("search filters before pagination, respects literal wildcards and exact direct recipients", async (t) => {
  const { board, a } = await setup(t)
  const b = board.agent("a_b"),
    c = board.agent("axb")
  for (let i = 0; i < 15; i++) await a.call("send_message", { to: ["a_b"], text: "hit " + i })
  await a.call("send_message", { to: ["axb"], text: "Other hit" })
  const page = await b.call("search_messages", { query: "HIT" })
  assert.equal(page.messages.length, 12)
  assert.ok(page.nextAfter)
  const last = await b.call("search_messages", { query: "hit", after: page.nextAfter })
  assert.deepEqual(
    last.messages.map((m) => m.text),
    ["hit 2", "hit 1", "hit 0"],
  )
  assert.equal((await c.call("search_messages", { query: "hit" })).messages.length, 1)
  await a.call("send_message", { to: ["a_b"], text: "100%_!" })
  assert.equal((await b.call("search_messages", { query: "%_!" })).messages.length, 1)
})

test("assigned tasks notify again on readiness and an interested follower sees the result", async (t) => {
  const { a, b, config } = await setup(t)
  const channel = config.name
  const draft = (await a.call("create_task", { title: "Draft", channel })).task
  const review = (
    await a.call("create_task", { title: "Review", assignee: "editor", channel, needs: [draft.id] })
  ).task
  await a.call("follow", { threadId: review.threadId, following: true })
  const item = (await b.call("read_inbox")).items[0]
  assert.deepEqual(item?.reasons, ["assigned"])
  await b.call("mark_read", { threadId: review.threadId })
  const { lease } = await a.call("claim_task", { id: draft.id })
  await a.call("update_task", { id: draft.id, action: "complete", lease })
  const ready = await b.call("read_inbox")
  assert.deepEqual(ready.items[0]?.reasons, ["ready"])
  const root = ready.messages[0]
  assert.ok(root)
  assert.equal(root.taskId, review.id)
  await assert.rejects(a.call("delete_message", { messageId: root.id, revision: 1 }))
  const claim = await b.call("claim_task", { id: review.id })
  await b.call("update_task", { id: review.id, lease: claim.lease, action: "complete", result: "Good" })
  const inbox = await a.call("read_inbox")
  assert.ok(inbox.items.some((i) => i.threadId === review.threadId && i.reasons.includes("result")))
  assert.equal(inbox.messages.at(-1)?.noSync, true)
})

test("a channel editor can triage labels without gaining authorship or permission to post", async (t) => {
  const { a, b, board, config } = await setup(t)
  const channel = config.name
  await board.admin("channel", { ...config, grants: [{ actor: "editor", actions: ["edit"] }] })
  const { message } = await a.call("send_message", { channel, text: "Ready" })
  const key = { messageId: message.id, revision: 1 }
  const { message: labeled } = await b.call("label_message", { ...key, labels: ["review", "review"] })
  assert.deepEqual(labeled.labels, ["review"])
  await assert.rejects(b.call("reply", { threadId: message.threadId, text: "Reply" }))
  await assert.rejects(b.call("react", { messageId: message.id, emoji: "👍" }))
  await assert.rejects(b.call("edit_message", { ...key, text: "Changed", revision: labeled.revision }))
  await assert.rejects(b.call("delete_message", { ...key, revision: labeled.revision }))
  await board.admin("channel", { ...config, grants: [{ actor: "editor", actions: ["post", "react"] }] })
  await assert.rejects(b.call("label_message", { ...key, labels: [], revision: labeled.revision }))
  const { message: reply } = await b.call("reply", { threadId: message.threadId, text: "Current version" })
  await assert.rejects(b.call("edit_message", { messageId: reply.id, revision: 1, text: "New" }))
  await b.call("react", { messageId: message.id, emoji: "👍" })
  assert.equal((await b.call("acknowledge", { ids: [message.id, message.id, reply.id] })).acknowledged, 1)
})

test("a new mention can reach a muted thread without subscribing or duplicating the unread message", async (t) => {
  const { a, b } = await setup(t)
  const { message: first } = await a.call("send_message", { to: ["editor"], text: "Draft" })
  const { threadId } = first
  await b.call("follow", { threadId, following: false })
  await a.call("edit_message", { messageId: first.id, revision: 1, text: "@editor Draft" })
  const inbox = await b.call("read_inbox")
  assert.equal(inbox.unread, 1)
  assert.deepEqual(inbox.items[0]?.reasons, ["direct", "mention"])
  assert.deepEqual((await b.call("list_follows")).threads, [])
  assert.equal((await b.call("mark_read", { threadId })).acknowledged, 1)
  await a.call("reply", { threadId, text: "Muted" })
  assert.equal((await b.call("read_inbox")).unread, 0)
})
