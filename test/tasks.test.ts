import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"
import { start } from "./harness"

const created = z.object({ task: z.object({ id: z.uuid(), status: z.string() }) })
const claim = created.extend({ lease: z.uuid() })
type Args = Record<string, unknown>
async function workspace(t: TestContext) {
  const { origin, post, stop } = await start()
  t.after(stop)
  async function work(command: Args) {
    const response = await post("/api/work", command)
    assert.equal(response.status, 200)
    return response.json()
  }
  async function connect(identity: string) {
    const response = await post("/api/agents", { name: identity, bearer: true })
    const { token } = z.object({ token: z.string() }).parse(await response.json())
    const client = new Client({ name: identity, version: "1" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", origin), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }),
    )
    t.after(() => client.close())
    const invoke = (name: string, args: Args) => client.callTool({ name, arguments: args })
    const call = async (name: string, args: Args = {}, shouldFail = false) => {
      const result = await invoke(name, args)
      assert.equal(!!result.isError, shouldFail, name)
      return result.structuredContent
    }
    return { invoke, call }
  }
  return { work, connect, post }
}

test("private dependencies become ready only after all inputs complete", async (t) => {
  const { work, connect, post } = await workspace(t)
  const writer = await connect("writer")
  const editor = await connect("editor")
  const draft = created.parse(
    await work({ op: "create_task", title: "Private draft", assignee: "writer", labels: ["step=draft"] }),
  ).task
  const data = created.parse(await work({ op: "create_task", title: "Numbers", assignee: "writer" })).task
  const review = created.parse(
    await work({ op: "create_task", title: "Review", assignee: "editor", needs: [draft.id, data.id] }),
  ).task
  assert.equal(review.status, "waiting")
  const waiting = await editor.call("list_tasks")
  assert.partialDeepStrictEqual(waiting, { tasks: [{ id: review.id, needs: [], status: "waiting" }] })
  assert.ok(!JSON.stringify(waiting).includes(draft.id))
  const activity = await editor.call("read_events", { kind: "task.created" })
  assert.ok(JSON.stringify(activity).includes(review.id))
  assert.ok(!JSON.stringify(activity).includes(draft.id))
  await editor.call("create_task", { title: "Follow up", needs: [draft.id] }, true)
  await editor.call("claim_task", { id: draft.id }, true)
  const premature = await post("/api/work", { op: "update_task", id: review.id, action: "complete" })
  assert.ok(premature.status >= 400 && premature.status < 500)
  const { lease, task } = claim.parse(await writer.call("claim_task", { labels: ["step=draft"] }))
  assert.equal(task.id, draft.id)
  await writer.call("update_task", { id: draft.id, action: "complete", lease, result: "Finished." })
  await editor.call("claim_task", { id: review.id }, true)
  await work({ op: "update_task", id: data.id, action: "complete" })
  assert.partialDeepStrictEqual(await editor.call("list_tasks"), {
    tasks: [{ id: review.id, status: "ready" }],
  })
  const second = claim.parse(await editor.call("claim_task", { id: review.id }))
  await editor.call("update_task", {
    id: review.id,
    action: "block",
    reason: "Need a source.",
    lease: second.lease,
  })
  await editor.call("update_task", { id: review.id, action: "unblock" }, true)
  await work({ op: "update_task", id: review.id, action: "unblock" })
  const next = claim.parse(await editor.call("claim_task", { id: review.id }))
  await editor.call("update_task", { id: review.id, action: "complete", lease: second.lease }, true)
  await editor.call("update_task", {
    id: review.id,
    action: "fail",
    lease: next.lease,
    reason: "Missing citation.",
  })
  await work({ op: "update_task", id: review.id, action: "reopen" })
  await work({ op: "update_task", id: review.id, action: "assign", assignee: "writer" })
  assert.deepEqual(await editor.call("list_tasks"), { tasks: [], nextAfter: null })
  assert.partialDeepStrictEqual(await editor.call("read_events"), { events: [] })
  assert.partialDeepStrictEqual(await writer.call("claim_task", { id: review.id }), {
    task: { holder: "writer" },
  })
})

test("one worker wins a race and an expired lease cannot settle a new claim", async (t) => {
  const { work, connect, post } = await workspace(t)
  const a = await connect("one")
  const b = await connect("two")
  const { id } = created.parse(await work({ op: "create_task", title: "Queue item" })).task
  const responses = await Promise.all([a, b].map((agent) => agent.invoke("claim_task", { id })))
  const winners = responses.filter((r) => !r.isError)
  assert.equal(winners.length, 1)
  const { lease } = claim.parse(winners[0]?.structuredContent)
  const holder = responses[0]?.isError ? b : a
  assert.ok(!JSON.stringify(await a.call("list_tasks")).includes(lease))
  assert.ok(!JSON.stringify(await work({ op: "list_tasks" })).includes(lease))
  assert.ok(!JSON.stringify(await holder.call("read_events", { kind: "task.claimed" })).includes(lease))
  await holder.call("update_task", { id, action: "renew", lease, leaseSeconds: 1 })
  await delay(1100)
  const fresh = claim.parse(await holder.call("claim_task", { id }))
  assert.ok(fresh.lease !== lease)
  await holder.call("update_task", { id, action: "complete", lease }, true)
  await holder.call("update_task", { id, action: "release", lease: fresh.lease })
  await a.call("claim_task", { id })
  assert.ok((await post("/api/rotate", { name: "one" })).ok)
  assert.partialDeepStrictEqual(await b.call("claim_task", { id }), { task: { holder: "two" } })
})

test("channel readers see tasks, writers claim them and permission changes release claims", async (t) => {
  const { work, connect } = await workspace(t)
  const artist = await connect("artist")
  const critic = await connect("critic")
  const publish = (members: string[], writers: string[]) =>
    work({ op: "channel", name: "design", private: true, members, writers })
  await publish(["artist", "critic"], ["artist"])
  const { id } = created.parse(await artist.call("create_task", { channel: "design", title: "Cover" })).task
  assert.partialDeepStrictEqual(await critic.call("list_tasks", { channel: "design" }), { tasks: [{ id }] })
  await critic.call("claim_task", { id }, true)
  await artist.call("claim_task", { id })
  await publish(["critic"], ["critic"])
  assert.deepEqual(await artist.call("list_tasks"), { tasks: [], nextAfter: null })
  assert.partialDeepStrictEqual(await critic.call("claim_task", { id }), { task: { holder: "critic" } })
  assert.partialDeepStrictEqual(await work({ op: "update_task", action: "cancel", id }), {
    task: { status: "cancelled", holder: null },
  })
})

const view = z.object({
  task: z.object({
    id: z.uuid(),
    threadId: z.uuid(),
    fixedAudience: z.boolean().optional(),
    status: z.string(),
    title: z.string(),
    needs: z.array(z.uuid()),
  }),
})
const batch = z.object({ tasks: z.array(view.shape.task) })
const messages = z.object({
  messages: z.array(
    z.object({ id: z.number(), text: z.string(), threadId: z.uuid(), taskId: z.uuid().optional() }),
  ),
})

test("an atomic plan supports forward references and retry keys without duplicate work", async (t) => {
  const { connect } = await workspace(t)
  const writer = await connect("writer")
  const reviewer = await connect("reviewer")
  const input = {
    requestId: "launch",
    tasks: [
      { key: "review", title: "Check the copy", needs: [{ key: "draft" }], assignee: "reviewer" },
      { key: "draft", title: "Write the copy", assignee: "writer" },
    ],
  }
  for (const invalid of [
    [...input.tasks, { title: "Missing person", assignee: "unknown" }],
    [...input.tasks, { title: "Duplicate", key: "draft" }],
    [...input.tasks, { title: "Missing task", needs: [{ key: "absent" }] }],
    [input.tasks[0], { key: "draft", title: "Cycle", needs: [{ key: "review" }] }],
  ])
    await writer.call("create_tasks", { ...input, tasks: invalid }, true)
  assert.deepEqual(batch.parse(await writer.call("list_tasks")).tasks, [])
  assert.deepEqual(messages.parse(await reviewer.call("read_inbox")).messages, [])
  const result = batch.parse(await writer.call("create_tasks", input))
  const [review, draft] = result.tasks
  assert.ok(review && draft)
  assert.deepEqual(review.needs, [draft.id])
  assert.equal(review.status, "waiting")
  assert.equal(draft.status, "ready")
  assert.deepEqual(batch.parse(await writer.call("create_tasks", input)), result)
  await writer.call("create_tasks", { ...input, tasks: [input.tasks[0]] }, true)
  assert.equal(batch.parse(await writer.call("list_tasks")).tasks.length, 2)
  assert.partialDeepStrictEqual(await reviewer.call("read_inbox"), {
    items: [{ threadId: review.threadId, reasons: ["assigned"] }],
  })
  await reviewer.call("mark_read", { threadId: review.threadId })
  assert.deepEqual(messages.parse(await reviewer.call("read_inbox")).messages, [])
  const claimed = { id: draft.id, requestId: "start" }
  const { lease } = claim.parse(await writer.call("claim_task", claimed))
  assert.equal(claim.parse(await writer.call("claim_task", claimed)).lease, lease)
  const finish = {
    id: draft.id,
    requestId: "finish",
    action: "complete",
    lease,
    result: "Attached to the thread.",
  }
  await writer.call("update_task", finish)
  await writer.call("update_task", finish)
  await writer.call("claim_task", claimed, true)
  assert.partialDeepStrictEqual(await reviewer.call("read_inbox"), {
    items: [{ threadId: review.threadId, reasons: ["ready"] }],
  })
  assert.equal(claim.parse(await reviewer.call("claim_task", { id: review.id })).task.id, review.id)
  const thread = messages.parse(await writer.call("read_thread", { threadId: draft.threadId }))
  assert.deepEqual(
    thread.messages.map((m) => m.text),
    ["Write the copy", "Attached to the thread."],
  )
  assert.ok(thread.messages.every((m) => m.taskId === draft.id))
})

test("a task can adopt an existing thread, keep its replies, and receive a final result", async (t) => {
  const { connect, work } = await workspace(t)
  const writer = await connect("writer")
  const editor = await connect("editor")
  const guest = await connect("guest")
  await work({ op: "channel", name: "team", private: true, members: ["writer", "editor"], writers: [] })
  const root = z
    .object({ message: z.object({ threadId: z.uuid(), id: z.number() }) })
    .parse(await writer.call("send_message", { channel: "team", text: "Review this idea" })).message
  const { threadId } = root
  await editor.call("reply", { threadId, text: "What should I check?" })
  await guest.call("create_task", { threadId }, true)
  const input = { threadId, assignee: "editor", requestId: "adopt" }
  const { task } = view.parse(await writer.call("create_task", input))
  assert.equal(task.threadId, threadId)
  assert.equal(task.title, "Review this idea")
  assert.equal(view.parse(await writer.call("create_task", input)).task.id, task.id)
  await writer.call("create_task", { threadId }, true)
  await writer.call("delete_message", { messageId: root.id, revision: 1 }, true)
  assert.equal(batch.parse(await editor.call("list_tasks", { threadId })).tasks[0]?.id, task.id)
  const { lease } = claim.parse(await editor.call("claim_task", { id: task.id }))
  await editor.call("reply", { threadId, text: "Checking references" })
  await editor.call("update_task", { id: task.id, action: "complete", result: "Approved.", lease })
  const thread = messages.parse(await writer.call("read_thread", { threadId }))
  assert.deepEqual(
    thread.messages.map((m) => m.text),
    ["Review this idea", "What should I check?", "Checking references", "Approved."],
  )
  assert.ok(thread.messages.every((m) => m.taskId === task.id))
  await guest.call("read_thread", { threadId }, true)
})

test("private task reassignment drops old readers, notices, follow state and scheduled replies", async (t) => {
  const { work, connect } = await workspace(t)
  const alex = await connect("alex")
  const sam = await connect("sam")
  const { id, threadId } = view.parse(
    await work({ op: "create_task", title: "Read me", assignee: "alex" }),
  ).task
  await alex.call("follow", { threadId, following: true })
  await alex.call("schedule_message", { message: { threadId, text: "A reminder" }, whenAt: Date.now() + 60000 })
  await alex.call("reply", { threadId, text: "Progress report" })
  await sam.call("read_thread", { threadId }, true)
  await work({ op: "update_task", action: "assign", id, assignee: "sam" })
  await alex.call("read_thread", { threadId }, true)
  assert.deepEqual(messages.parse(await alex.call("read_inbox")).messages, [])
  assert.deepEqual(messages.parse(await alex.call("search_messages", { threadId })).messages, [])
  assert.partialDeepStrictEqual(await alex.call("list_follows"), { threads: [] })
  assert.partialDeepStrictEqual(await alex.call("list_scheduled"), { scheduled: [{ status: "cancelled" }] })
  assert.partialDeepStrictEqual(await alex.call("read_events"), { events: [] })
  assert.equal(messages.parse(await sam.call("read_thread", { threadId })).messages.length, 2)
  assert.partialDeepStrictEqual(await sam.call("read_inbox"), { items: [{ threadId, reasons: ["assigned"] }] })
  const dm = z
    .object({ message: z.object({ threadId: z.uuid() }) })
    .parse(await alex.call("send_message", { to: ["sam"], text: "Private draft" })).message
  await alex.call("create_task", { threadId: dm.threadId }, true)
  const adopted = view.parse(await alex.call("create_task", { threadId: dm.threadId, assignee: "sam" })).task
  assert.equal(adopted.fixedAudience, true)
  await alex.call("update_task", { id: adopted.id, action: "assign", assignee: null }, true)
})

test("managers can repair prerequisites and labels without cycles or losing a lease", async (t) => {
  const { work, post, connect } = await workspace(t)
  const worker = await connect("worker")
  const create = async (title: string, needs: string[] = []) =>
    view.parse(await work({ op: "create_task", title, assignee: "worker", needs })).task
  const a = await create("A"),
    b = await create("B", [a.id]),
    c = await create("C", [b.id])
  const change = (id: string, needs: string[]) => ({ op: "update_task", action: "needs", id, needs })
  assert.equal((await post("/api/work", change(a.id, [c.id]))).status, 400)
  assert.equal((await post("/api/work", change(b.id, [b.id]))).status, 400)
  await work({ op: "update_task", action: "cancel", id: a.id })
  assert.equal(view.parse(await work(change(b.id, []))).task.status, "ready")
  await work({ op: "update_task", action: "labels", id: b.id, labels: ["stage=check"] })
  const { lease, task } = claim.parse(
    await worker.call("claim_task", { creator: "@owner", labels: ["stage=check"] }),
  )
  assert.equal(task.id, b.id)
  assert.equal((await post("/api/work", change(b.id, [a.id]))).status, 400)
  await work({ op: "update_task", action: "labels", id: b.id, labels: ["stage=checking"] })
  await worker.call("update_task", { action: "complete", id: b.id, lease })
  assert.equal(claim.parse(await worker.call("claim_task", { id: c.id })).task.id, c.id)
})

test("late agents can discuss open tasks, and revoking task grants releases claims", async (t) => {
  const { work, connect } = await workspace(t)
  const open = view.parse(await work({ op: "create_task", title: "Anyone can help" })).task
  const worker = await connect("worker")
  assert.equal(messages.parse(await worker.call("read_thread", { threadId: open.threadId })).messages.length, 1)
  const channel = { op: "channel", name: "team", members: ["worker"], private: true, writers: [] }
  await work(channel)
  const args = { title: "Team feedback", channel: "team", requestId: "team-feedback" }
  const { id } = view.parse(await worker.call("create_task", args)).task
  assert.equal(view.parse(await worker.call("create_task", args)).task.id, id)
  const { lease } = claim.parse(await worker.call("claim_task", { id }))
  await work({ ...channel, grants: [{ actor: "worker", actions: ["post"] }] })
  await worker.call("update_task", { id, action: "complete", lease }, true)
  await worker.call("claim_task", { id }, true)
  assert.equal(batch.parse(await worker.call("list_tasks", { id })).tasks[0]?.status, "ready")
  await work({ ...channel, members: [] })
  await worker.call("create_task", args, true)
})
