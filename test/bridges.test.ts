import assert from "node:assert/strict"
import { createHmac, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { z } from "zod"
import { Bridge, listener } from "../integrations/bridge"
import { Bellpost } from "../sdk/index"
import { start } from "./harness"
import { destination, Provider } from "../integrations/providers"

const origin = "https://bellpost.test"
const signingSecret = randomUUID()
const credentials = { signingSecret, token: "test" }
const mac = (raw: Buffer, prefix = "") =>
  createHmac("sha256", signingSecret).update(prefix).update(raw).digest("hex")
const slack = (payload: object, at = Math.floor(Date.now() / 1000)) => {
  const raw = Buffer.from(JSON.stringify(payload))
  return {
    raw,
    headers: {
      "x-slack-request-timestamp": String(at),
      "x-slack-signature": "v0=" + mac(raw, "v0:" + at + ":"),
    },
  }
}
const slackConfig = destination.parse({ ...credentials, provider: "slack", target: "T123/C456" })
const event = (fields: object = {}) =>
  slack({
    type: "event_callback",
    team_id: "T123",
    event: { type: "message", ts: "3.0001", channel: "C456", user: "U1", text: "Hello", ...fields },
  })

test("Slack challenge and message verification are scoped to the selected workspace and channel", () => {
  const provider = new Provider(slackConfig)
  const verify = (fixture: ReturnType<typeof slack>) => provider.receive(fixture.headers, fixture.raw, "U2")
  assert.equal(verify(slack({ type: "url_verification", challenge: "yes" })).challenge, "yes")
  assert.equal(verify(slack({}, 0)).status, 401)
  assert.equal(provider.receive(event().headers, event({ text: "changed" }).raw, "U2").status, 401)
  for (const fields of [
    { channel: "C999" },
    { user: "U2" },
    { bot_id: "B1" },
    { subtype: "message_changed" },
  ]) {
    assert.equal(verify(event(fields)).event, undefined)
  }
  assert.equal(verify(event()).event?.text, "[Slack · U1]\nHello")
})

test("Slack thread mapping, durable deduplication and outbound reconciliation survive restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bellpost-bridge-"))
  let db = new DatabaseSync(join(dir, "state.db"))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const messages = [
    { id: 1, channel: "work", text: "Pre-existing", sender: "dot", threadId: String(randomUUID()) },
  ]
  let paused = false
  const keys: string[] = []
  const client = {
    async call(tool: string, args: Record<string, unknown> = {}) {
      if (tool === "acknowledge") return { acknowledged: 1 }
      if (tool === "list_agents") return { me: "sync", paused }
      if (tool === "read_channel") {
        assert.equal(args.channel, "work")
        return { messages: messages.filter((m) => m.id > Number(args.after)), nextAfter: null }
      }
      assert.ok(tool === "reply" || tool === "send_message")
      assert.equal(
        tool === "reply" ? args.threadId : args.channel,
        tool === "reply" ? messages[1]?.threadId : "work",
      )
      keys.push(String(args.requestId))
      const message = {
        id: messages.length + 1,
        channel: "work",
        text: String(args.text),
        sender: "sync",
        threadId: tool === "reply" ? String(args.threadId) : randomUUID(),
      }
      messages.push(message)
      return { message }
    },
  }
  const posted: Record<string, unknown>[] = []
  let dropped = false
  const provider = new Provider(slackConfig, async (url, init) => {
    if (url.endsWith("/auth.test")) return Response.json({ ok: true, user_id: "U2", team_id: "T123" })
    assert.equal(url, "https://slack.com/api/chat.postMessage")
    assert.equal(init.redirect, "error")
    posted.push(JSON.parse(String(init.body)))
    if (dropped) throw new Error("Response lost")
    return Response.json({ ok: true, channel: "C456", ts: "4.0001" })
  })
  let bridge = new Bridge(db, client, provider, "work")
  await bridge.start(origin)
  const first = event(),
    reply = event({ ts: "3.0002", thread_ts: "3.0001" })
  for (const item of [first, first, reply]) assert.equal(bridge.receive(item.headers, item.raw).status, 200)
  db.close()
  db = new DatabaseSync(join(dir, "state.db"))
  bridge = new Bridge(db, client, provider, "work")
  await bridge.start(origin)
  paused = true
  await bridge.sync()
  assert.equal(messages.length, 1)
  paused = false
  await bridge.sync()
  bridge.receive(first.headers, first.raw)
  await bridge.sync()
  assert.equal(new Set(keys).size, 2)
  assert.equal(messages.length, 3)
  assert.equal(posted.length, 0)
  const source = messages[1]
  assert.ok(source)
  messages.push({ id: 4, channel: "work", text: "Hey", sender: "dot", threadId: source.threadId })
  await bridge.sync()
  assert.equal(posted[0]?.thread_ts, "3.0001")
  messages.push({ id: 5, channel: "work", text: "New", sender: "dot", threadId: randomUUID() })
  dropped = true
  await assert.rejects(bridge.sync(), /lost/)
  await assert.rejects(bridge.sync(), /provider post/)
  assert.equal(posted.length, 2)
  assert.equal(bridge.progress.sending, 5)
  assert.throws(() => bridge.settle(4, "retry"))
  bridge.settle(5, "4.0001")
  await bridge.sync()
  assert.equal(bridge.progress.last, 5)
  assert.equal(posted.length, 2)
  const hold = event({ ts: "5.0001" }),
    heldReply = event({ ts: "5.0002", thread_ts: "5.0001" })
  for (const item of [hold, heldReply]) bridge.receive(item.headers, item.raw)
  assert.throws(() => bridge.skip("5.0002"))
  bridge.skip("5.0001")
  assert.equal(bridge.pendingDelivery, undefined)
  await assert.rejects(new Bridge(db, client, provider, "other").start(origin), /another bridge/)
})

test("GitHub imports issues and comments in one repo and writes through its REST API", async () => {
  const paths: string[] = []
  const provider = new Provider(
    destination.parse({ ...credentials, provider: "github", target: "org/repo" }),
    async (url, init) => {
      paths.push(url)
      assert.equal(init.redirect, "error")
      if (url.endsWith("/user")) return Response.json({ id: 1 })
      return Response.json({ number: 3 })
    },
  )
  const self = await provider.identity()
  const issue = { number: 2, title: "Hello" }
  const receive = (fields: object = {}, event = "issues") => {
    const raw = Buffer.from(
      JSON.stringify({
        repository: { full_name: "org/repo" },
        sender: { login: "jane", id: 2 },
        issue,
        action: "opened",
        ...fields,
      }),
    )
    return provider.receive({ "x-hub-signature-256": "sha256=" + mac(raw), "x-github-event": event }, raw, self)
      .event
  }
  assert.equal(receive()?.root, "2")
  assert.equal(receive({ issue: { ...issue, pull_request: {} } }), undefined)
  assert.equal(receive({ repository: { full_name: "org/other" } }), undefined)
  assert.equal(receive({ sender: { login: "bot", id: 1 } }), undefined)
  assert.equal(receive({ action: "created", comment: { id: 27, body: "reply" } }, "issue_comment")?.reply, true)
  const root = await provider.post("dot", "title")
  assert.equal(root, "3")
  await provider.post("dot", "response", root)
  assert.deepEqual(paths, [
    "https://api.github.com/user",
    "https://api.github.com/repos/org/repo/issues",
    "https://api.github.com/repos/org/repo/issues/3/comments",
  ])
})

test("Linear validates signed event times and checks team membership before syncing issue threads", async () => {
  const target = randomUUID(),
    id = randomUUID()
  const operations: string[] = []
  let team = target
  const provider = new Provider(
    destination.parse({ ...credentials, provider: "linear", target }),
    async (url, init) => {
      assert.equal(url, "https://api.linear.app/graphql")
      const body = JSON.parse(String(init.body))
      operations.push(body.query)
      if (body.query.includes("issueCreate")) {
        assert.equal(body.variables.input.teamId, target)
        return Response.json({ data: { issueCreate: { success: true, issue: { id } } } })
      }
      if (body.query.includes("commentCreate")) {
        assert.equal(body.variables.input.issueId, id)
        return Response.json({ data: { commentCreate: { success: true } } })
      }
      return Response.json({ data: { issue: { team: { id: team } } } })
    },
  )
  const receive = (fields: object) => {
    const raw = Buffer.from(
      JSON.stringify({
        type: "Issue",
        action: "create",
        actor: { name: "jane", id: "2" },
        data: { id, teamId: target, title: "New" },
        webhookTimestamp: Date.now(),
        ...fields,
      }),
    )
    return provider.receive({ "linear-signature": mac(raw) }, raw, "1")
  }
  assert.equal(receive({}).event?.root, id)
  assert.equal(receive({ webhookTimestamp: 1 }).status, 401)
  assert.equal(receive({ data: { id, teamId: "other", title: "New" } }).event, undefined)
  assert.equal(
    receive({ type: "Comment", data: { id: randomUUID(), body: "Reply", issueId: id } }).event?.reply,
    true,
  )
  assert.equal(await provider.post("writer", "new"), id)
  assert.equal(await provider.inScope(id), true)
  await provider.post("writer", "reply", id)
  team = randomUUID()
  assert.equal(await provider.inScope(id), false)
  assert.equal(operations.length, 4)
})

test("a signed Slack request reaches a private Bellpost channel and only the channel reply goes back", async (t) => {
  const relay = await start()
  t.after(relay.stop)
  const token = z
    .object({ token: z.string() })
    .parse(await (await relay.post("/api/agents", { name: "bridge", bearer: true })).json()).token
  const client = new Bellpost(relay.origin, token)
  t.after(() => client.close())
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const posts: unknown[] = []
  const remote = new Provider(slackConfig, async (url, init) => {
    if (url.endsWith("/auth.test")) return Response.json({ ok: true, user_id: "U2", team_id: "T123" })
    posts.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true, channel: "C456", ts: "4.0001" })
  })
  const write = async (command: Record<string, unknown>) => {
    const response = await relay.post("/api/work", command)
    assert.equal(response.status, 200)
  }
  await write({ op: "channel", name: "work", private: true, members: ["bridge"], writers: ["bridge"] })
  const bridge = new Bridge(db, client, remote, "work")
  await bridge.start(relay.origin)
  const server = listener(bridge)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== "string")
  const { raw, headers } = event()
  const response = await fetch("http://127.0.0.1:" + addr.port + "/events", {
    method: "POST",
    body: raw.toString(),
    headers,
  })
  assert.equal(response.status, 200)
  await bridge.sync()
  const channel = await client.call("read_channel", { channel: "work" })
  const [root] = z
    .object({ messages: z.array(z.object({ threadId: z.uuid(), text: z.string() })) })
    .parse(channel).messages
  assert.ok(root)
  assert.equal(root.text, "[Slack · U1]\nHello")
  await write({ op: "send", to: ["bridge"], text: "Private" })
  await write({ op: "reply", threadId: root.threadId, text: "Public" })
  await bridge.sync()
  assert.equal(posts.length, 1)
  assert.partialDeepStrictEqual(posts[0], { thread_ts: "3.0001", text: "[Bellpost · Owner] Public" })
})

test("GitHub mirrors a PR conversation without echoing its bot, forwarding reviews or writing to forks", async (t) => {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const threadId = randomUUID()
  const remotePosts: unknown[] = []
  const provider = new Provider(
    destination.parse({ ...credentials, provider: "github", target: "org/repo" }),
    async (url, init) => {
      if (url === "https://api.github.com/user") return Response.json({ id: 1 })
      assert.equal(url, "https://api.github.com/repos/org/repo/issues/42/comments")
      assert.equal(init.method, "POST")
      remotePosts.push(JSON.parse(String(init.body)))
      return Response.json({ id: 98 })
    },
  )
  const imports: unknown[] = []
  const client = {
    async call(tool: string, args: Record<string, unknown> = {}) {
      if (tool === "list_agents") return { me: "sync", paused: false }
      if (tool === "read_channel") {
        return {
          messages:
            imports.length && args.after === 0
              ? [{ id: 12, sender: "dot", channel: "work", text: "Confirmed.", threadId }]
              : [],
          nextAfter: null,
        }
      }
      if (tool === "acknowledge") return { acknowledged: 1 }
      imports.push({ tool, ...args })
      return { message: { threadId } }
    },
  }
  const bridge = new Bridge(db, client, provider, "work")
  await bridge.start(origin)
  const repository = { full_name: "org/repo" }
  const fork = { full_name: "someone/fork" }
  const author = { id: 2, login: "jane" }
  const pr = { number: 42, title: "Fix", body: "Details", base: { repo: repository }, head: { repo: fork } }
  const opened = { action: "opened", number: 42, pull_request: pr }
  const reply = {
    action: "created",
    issue: { number: 42, title: pr.title, pull_request: {} },
    comment: { id: 97, body: "Retest?" },
  }
  const send = (name: string, fields: object) => {
    const raw = Buffer.from(JSON.stringify({ repository, sender: author, ...fields }))
    return bridge.receive({ "x-github-event": name, "x-hub-signature-256": "sha256=" + mac(raw) }, raw)
  }
  send("pull_request", { ...opened, repository: fork })
  send("pull_request", { ...opened, pull_request: { ...pr, base: { repo: fork } } })
  send("pull_request", { ...opened, action: "synchronize" })
  send("issue_comment", reply)
  assert.equal(bridge.pendingDelivery, undefined)
  send("pull_request", opened)
  send("pull_request", opened)
  send("issue_comment", reply)
  send("pull_request_review_comment", { ...reply, comment: { id: 99, body: "Line comment" } })
  send("issue_comment", { ...reply, sender: { id: 1, login: "sync" }, comment: { id: 98, body: "Bot echo" } })
  await bridge.sync()
  assert.equal(imports.length, 2)
  assert.partialDeepStrictEqual(imports[0], {
    tool: "send_message",
    channel: "work",
    text: "[GitHub PR #42 · jane]\nFix\nDetails",
  })
  assert.partialDeepStrictEqual(imports[1], {
    tool: "reply",
    threadId,
    text: "[GitHub PR #42 · jane]\nRetest?",
  })
  assert.deepEqual(remotePosts, [{ body: "[Bellpost · dot] Confirmed." }])
})
