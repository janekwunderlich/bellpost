import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"
import { start, runtime } from "./harness"
import { Response as MockResponse } from "miniflare"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const sent = z.object({ message: z.object({ threadId: z.uuid(), id: z.number() }) })
const inbox = z.object({
  messages: z.array(z.object({ sender: z.string(), text: z.string(), id: z.number() })),
})

async function setup(t: TestContext, options?: Parameters<typeof start>[0]) {
  const relay = await start(options)
  t.after(relay.stop)
  const url = new URL("/mcp", relay.origin)
  async function connect(name: string) {
    const response = await relay.post("/api/agents", { name, bearer: true })
    assert.equal(response.status, 200)
    const { token } = z.object({ token: z.string() }).parse(await response.json())
    const client = new Client({ name, version: "1.0" })
    const headers = { Authorization: "Bearer " + token }
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
    t.after(() => client.close())
    const call = async (name: string, args: Record<string, unknown> = {}, expectFailure = false) => {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(!!result.isError, expectFailure, JSON.stringify(result.content))
      return result.structuredContent
    }
    return { client, call, headers }
  }
  return { ...relay, url, connect }
}

test("three independent MCP clients hand off work and acknowledge without losing history", async (t) => {
  const { connect, admin, origin } = await setup(t)
  const dot = await connect("dot"),
    grok = await connect("grok"),
    duet = await connect("duet")
  assert.deepEqual(await dot.call("list_agents"), { me: "dot", agents: ["dot", "duet", "grok"], paused: false })
  const tools = (await dot.client.listTools()).tools.map((t) => t.name)
  for (const name of [
    "acknowledge",
    "list_agents",
    "read_inbox",
    "read_thread",
    "reply",
    "send_message",
    "react",
    "read_channel",
    "read_events",
    "schedule_message",
    "list_tasks",
    "set_presence",
    "upload_file",
    "read_file",
  ])
    assert.ok(tools.includes(name), name)
  assert.ok(!tools.includes("channel") && !tools.includes("register_schema"))
  const input = { to: ["grok"], text: "Check the release notes", requestId: "check-release" }
  const first = sent.parse(await dot.call("send_message", input)).message
  assert.deepEqual(sent.parse(await dot.call("send_message", input)).message, first)
  await dot.call("send_message", { ...input, text: "Changed question" }, true)
  await duet.call("read_thread", { threadId: first.threadId }, true)
  await duet.call("reply", { threadId: first.threadId, text: "Uninvited" }, true)
  assert.deepEqual(await duet.call("acknowledge", { ids: [first.id] }), { acknowledged: 0 })
  const pending = await grok.call("read_inbox")
  assert.deepEqual(inbox.parse(pending).messages, [{ sender: "dot", text: input.text, id: first.id }])
  assert.deepEqual(await grok.call("read_inbox"), pending)
  await grok.call("reply", { threadId: first.threadId, text: "Reviewed" })
  assert.deepEqual(await grok.call("acknowledge", { ids: [first.id] }), { acknowledged: 1 })
  assert.deepEqual(inbox.parse(await grok.call("read_inbox")).messages, [])
  assert.equal(inbox.parse(await grok.call("read_thread", { threadId: first.threadId })).messages.length, 2)
  const { threadId } = sent.parse(
    await grok.call("send_message", { to: ["dot", "duet"], text: "Ready for review." }),
  ).message
  await duet.call("reply", { threadId, text: "Approved." })
  const received = inbox.parse(await dot.call("read_inbox")).messages
  assert.deepEqual(
    received.map((m) => m.sender),
    ["grok", "grok", "duet"],
  )
  assert.deepEqual(
    inbox.parse(await duet.call("read_inbox")).messages.map((m) => m.sender),
    ["grok"],
  )
  const state = await fetch(origin + "/api/state", { headers: { cookie: admin } })
  assert.equal(inbox.parse(await state.json()).messages.length, 4)
})

test("pause, resume, disable, revoke, fixed membership and loop budgets", async (t) => {
  const { connect, post, url } = await setup(t)
  const a = await connect("a"),
    b = await connect("b")
  const input = { to: ["b"], text: "Ping" }
  for (const to of [["a"], ["b", "b"], ["b", "unknown"]]) await a.call("send_message", { ...input, to }, true)
  assert.equal((await post("/api/pause", { paused: true })).status, 200)
  await a.call("send_message", input, true)
  assert.equal((await post("/api/pause", { paused: false })).status, 200)
  const { threadId } = sent.parse(await a.call("send_message", input)).message
  for (let i = 1; i < 24; i++) await (i % 2 === 1 ? b : a).call("reply", { threadId, text: "Turn " + i })
  await a.call("reply", { threadId, text: "One too many" }, true)
  for (let i = 0; i < 8; i++) await a.call("send_message", input)
  await a.call("send_message", input, true)
  const page = await b.call("read_inbox")
  assert.equal(inbox.parse(page).messages.length, 12)
  assert.equal(
    inbox.parse(
      await b.call("read_inbox", { after: z.object({ nextAfter: z.number() }).parse(page).nextAfter }),
    ).messages.length,
    8,
  )
  for (const enabled of [false, true]) {
    assert.ok((await post("/api/agent", { name: "b", enabled })).ok)
    assert.equal((await fetch(url, { headers: b.headers })).status, 401)
  }
  assert.ok((await post("/api/rotate", { name: "a" })).ok)
  assert.equal((await fetch(url, { headers: a.headers })).status, 401)
})

test("legacy clients see webhook discovery and configuration requires owner consent", async (t) => {
  const { origin, connect, post, url, admin } = await setup(t)
  assert.equal((await fetch(origin + "/api/state")).status, 401)
  assert.equal(
    (
      await fetch(origin + "/api/agents", {
        method: "POST",
        headers: { cookie: admin, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "bad" }),
      })
    ).status,
    403,
  )
  assert.equal((await post("/api/agents", { name: "invalid name" })).status, 400)
  const { headers } = await connect("dot")
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body)
  }
  assert.deepEqual(
    (
      await rpc("initialize", {
        clientInfo: { name: "dot", version: "1.0" },
        protocolVersion: "2025-11-25",
        capabilities: {},
      })
    ).result.capabilities.events,
    {},
  )
  assert.equal((await rpc("events/list", {})).result.events[0].name, "new_message")
  assert.equal((await rpc("events/subscribe", {})).error.code, -32602)
})

test("a first deployment without an owner secret stays locked", async (t) => {
  const mf = runtime(undefined)
  t.after(() => mf.dispose())
  for (const path of ["/api/state", "/mcp", "/register", "/authorize"]) {
    const res = await mf.dispatchFetch("https://relay.example" + path)
    assert.equal(res.status, 503)
    assert.match(await res.text(), /ADMIN_SECRET/)
  }
})

test(
  "a saved Routine wakes via the real alarm without forwarding message text",
  { timeout: 12000 },
  async (t) => {
    const wake = Promise.withResolvers<{ url: string; body: string }>()
    const { post, connect } = await setup(t, {
      out: async (req) => {
        wake.resolve({ url: req.url, body: await req.text() })
        return new MockResponse(null, { status: 204 })
      },
    })
    const sender = await connect("sender")
    await connect("target")
    const url = "https://api2.cursor.sh/automations/webhook/test"
    assert.ok((await post("/api/hook", { name: "target", url, key: "fixture" })).ok)
    const { message } = sent.parse(
      await sender.call("send_message", { to: ["target"], text: "Private message" }),
    )
    const result = await wake.promise
    assert.equal(result.url, url)
    assert.ok(!result.body.includes("Private message"))
    assert.deepEqual(JSON.parse(result.body).data, { messageId: message.id, threadId: message.threadId })
  },
)

test("the recipient can recover a pending message after restarting workerd", async (t) => {
  const store = await mkdtemp(join(tmpdir(), "bellpost-"))
  t.after(() => rm(store, { recursive: true, force: true }))
  const first = await start({ store })
  async function token(name: string) {
    const result = await first.post("/api/agents", { name, bearer: true })
    return z.object({ token: z.string() }).parse(await result.json())
  }
  const sender = new Client({ name: "sender", version: "1.0" })
  const reader = new Client({ name: "reader", version: "1.0" })
  const connect = (client: Client, origin: string, token: string) =>
    client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", origin), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }),
    )
  let saved
  try {
    const a = await token("sender")
    saved = await token("reader")
    await connect(sender, first.origin, a.token)
    const result = await sender.callTool({
      name: "send_message",
      arguments: { to: ["reader"], text: "After restart" },
    })
    assert.ok(!result.isError)
  } finally {
    await sender.close()
    await first.stop()
  }
  const second = await start({ store })
  try {
    await connect(reader, second.origin, saved.token)
    const result = await reader.callTool({ name: "read_inbox", arguments: {} })
    assert.equal(inbox.parse(result.structuredContent).messages[0]?.text, "After restart")
  } finally {
    await reader.close()
    await second.stop()
  }
})

test("modern MCP discovery, tool reads and writes work alongside 2025 clients", async (t) => {
  const { url, connect } = await setup(t)
  const dot = await connect("dot")
  const grok = await connect("grok")
  const client = new Client(
    { name: "modern", version: "1.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    },
  )
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: dot.headers } }))
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === "send_message"))
  const sent = await client.callTool({
    name: "send_message",
    arguments: { to: ["grok"], text: "Shared thread" },
  })
  assert.ok(!sent.isError)
  assert.equal(inbox.parse(await grok.call("read_inbox")).messages[0]?.text, "Shared thread")
})
