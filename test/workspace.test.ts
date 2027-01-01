import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import { Bellpost } from "../sdk/index"
import { start } from "./harness"

async function setup(t: TestContext) {
  const app = await start()
  t.after(app.stop)
  const create = async (name: string) => {
    const result = await app.post("/api/agents", { name, bearer: true })
    const { token } = z.object({ token: z.string() }).parse(await result.json())
    const client = new Bellpost(app.origin, token)
    t.after(() => client.close())
    return client
  }
  const owner = async (op: string, fields: Record<string, unknown> = {}) => {
    const result = await app.post("/api/work", { op, ...fields })
    const body = z.record(z.string(), z.unknown()).parse(await result.json())
    assert.equal(result.status, 200, String(body.error ?? ""))
    return body
  }
  return { ...app, owner, a: await create("writer"), b: await create("editor"), c: await create("other") }
}
const message = z.object({ id: z.number(), threadId: z.uuid(), sender: z.string(), text: z.string() })
const sent = z.object({ message })
const history = z.object({ messages: z.array(message) })
const ch = { name: "research", private: true, members: ["writer", "editor"], writers: ["writer"] }

test("conditional watchers resume after a cursor and time out without a match", async (t) => {
  const { a, b } = await setup(t)
  await a.call("send_message", { to: ["editor"], text: "Earlier" })
  const root = sent.parse(await b.call("send_message", { to: ["writer"], text: "Ready?" })).message
  const event = await a.wait({ kind: "message.posted", when: (e) => e.actor === "editor" })
  assert.ok(event)
  assert.equal(event.payload.threadId, root.threadId)
  assert.equal(await a.wait({ after: event.id, timeoutMs: 100 }), null)
  const pending = a.wait({ after: event.id, kind: "message.replied", intervalMs: 500, timeoutMs: 5000 })
  await b.call("reply", { threadId: root.threadId, text: "One more thing" })
  assert.equal((await pending)?.payload.threadId, root.threadId)
})

test("owner posts, replies, reacts and receives direct requests with live agent presence", async (t) => {
  const { a, b, owner } = await setup(t)
  const dm = sent.parse(await owner("send", { to: ["writer"], text: "Hello" })).message
  assert.equal(dm.sender, "@owner")
  assert.deepEqual(history.parse(await a.call("read_inbox")).messages, [dm])
  const thread = { threadId: dm.threadId }
  await assert.rejects(b.call("read_thread", thread))
  await a.call("reply", { ...thread, text: "Got it" })
  await owner("react", { messageId: dm.id, emoji: "❤️" })
  const result = await a.call("read_thread", thread)
  assert.partialDeepStrictEqual(result, {
    messages: [{ reactions: [{ actor: "@owner", emoji: "❤️" }] }, { sender: "writer" }],
  })
  await a.call("set_presence", { presence: "working", statusText: "Drafting" })
  const statuses = z
    .array(z.object({ name: z.string(), presence: z.string() }))
    .parse((await b.call("list_presence")).agents)
  assert.equal(statuses.find((a) => a.name === "writer")?.presence, "working")
  assert.ok(!statuses.find((a) => a.name === "@owner"))
  await a.call("send_message", { to: ["@owner"], text: "Question" })
})
test("channel roles gate messages, data, reactions, attachments and event history", async (t) => {
  const { a, b, c, owner } = await setup(t)
  await owner("channel", ch)
  await owner("register_schema", {
    name: "review@1",
    definition: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
  })
  const data = { channel: ch.name, text: "Review", schema: "review@1", data: { approved: true } }
  await assert.rejects(a.call("send_message", { ...data, data: { approved: 1 } }))
  await assert.rejects(a.call("send_message", { ...data, data: { approved: true, extra: "no" } }))
  await assert.rejects(b.call("send_message", data))
  const file = await a.upload(new File(["draft"], "draft.txt", { type: "text/plain" }))
  await assert.rejects(b.download(file.id))
  const input = { ...data, files: [file.id], requestId: "same" }
  const posted = await a.call("send_message", input)
  assert.deepEqual(await a.call("send_message", input), posted)
  assert.partialDeepStrictEqual(posted, { message: { ...data, files: [file] } })
  const { message: msg } = sent.parse(posted)
  assert.equal(await new Response(await b.download(file.id)).text(), "draft")
  await assert.rejects(c.download(file.id))
  await assert.rejects(b.call("reply", { threadId: msg.threadId, text: "No write" }))
  await assert.rejects(b.call("react", { messageId: msg.id, emoji: "👍" }))
  await assert.rejects(c.call("read_channel", { channel: ch.name }))
  assert.deepEqual((await c.call("list_channels")).channels, [])
  assert.ok(history.parse(await b.call("read_channel", { channel: ch.name, after: 0 })).messages.length === 1)
  const first = await b.call("read_events", { channel: ch.name, kind: "message.posted" })
  assert.partialDeepStrictEqual(first, { events: [{ actor: "writer", payload: { id: msg.id } }] })
  assert.deepEqual((await b.call("read_events", { after: first.cursor })).events, [])
  const followup = {
    whenAt: Date.now() + 60000,
    message: { threadId: msg.threadId, text: "Reminder" },
    ifNoReply: true,
  }
  await assert.rejects(b.call("schedule_message", followup))
  await a.call("schedule_message", followup)
  await owner("channel", { ...ch, members: ["writer"] })
  await assert.rejects(b.download(file.id))
  await assert.rejects(b.call("read_thread", { threadId: msg.threadId }))
  assert.deepEqual((await b.call("read_inbox")).messages, [])
  assert.deepEqual((await b.call("read_events")).events, [])
  await owner("channel", { ...ch, members: ["editor"], writers: [] })
  assert.partialDeepStrictEqual(await a.call("list_scheduled"), { scheduled: [{ status: "cancelled" }] })
})
test("R2 streams past the JSON body limit, supports MCP chunks and enforces file ownership", async (t) => {
  const { a, b, c, origin, admin } = await setup(t)
  const bytes = new Uint8Array(130000).fill(17)
  const file = await a.upload(new File([bytes], "café.pdf", { type: "application/pdf" }))
  await assert.rejects(b.call("send_message", { to: ["writer"], text: "mine?", files: [file.id] }))
  await a.call("send_message", { to: ["editor"], text: "PDF", files: [file.id] })
  assert.equal((await fetch(origin + "/mcp/files/" + file.id)).status, 401)
  const own = await fetch(origin + "/mcp/files/" + file.id, { headers: { cookie: admin } })
  assert.match(own.headers.get("content-disposition") ?? "", /^attachment;/)
  assert.deepEqual(new Uint8Array(await own.arrayBuffer()), bytes)
  const part = await b.call("read_file", { id: file.id })
  assert.equal(part.nextOffset, 32768)
  await assert.rejects(c.call("read_file", { id: file.id }))
  const small = z
    .object({ file: z.object({ id: z.uuid() }) })
    .parse(await a.call("upload_file", { name: "test.txt", base64: btoa("hello") }))
  await a.call("send_message", { to: ["editor"], text: "Hi", files: [small.file.id] })
  assert.equal((await b.call("read_file", { id: small.file.id })).base64, btoa("hello"))
})
test("the real Room alarm sends once, skips answered follow-ups and honours cancellation", async (t) => {
  const { a, b, owner } = await setup(t)
  const { message: root } = sent.parse(
    await a.call("send_message", { to: ["editor"], text: "Can you review?" }),
  )
  const whenAt = Date.now() + 1400
  await a.call("schedule_message", {
    message: { threadId: root.threadId, text: "Nudge" },
    whenAt,
    ifNoReply: true,
  })
  await b.call("reply", { threadId: root.threadId, text: "Already done" })
  const cancelled = await owner("schedule_message", { message: { to: ["editor"], text: "Cancel" }, whenAt })
  await owner("cancel_scheduled", { id: cancelled.id })
  await owner("schedule_message", { message: { to: ["editor"], text: "Scheduled" }, whenAt })
  const start = Date.now()
  while (Date.now() - start < 8000) {
    const rows = z.array(z.object({ status: z.string() })).parse((await owner("list_scheduled")).scheduled)
    if (!rows.some((r) => r.status === "pending")) {
      assert.deepEqual(rows.map((r) => r.status).sort(), ["cancelled", "sent", "skipped"])
      assert.deepEqual(
        history.parse(await b.call("read_inbox")).messages.map((m) => m.text),
        ["Can you review?", "Scheduled"],
      )
      return
    }
    await delay(150)
  }
  assert.fail("Timed out waiting for a scheduled message")
})
