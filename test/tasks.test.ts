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
