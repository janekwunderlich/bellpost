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
import { sqlite } from "../sdk/storage"
import { createBellpostAdapter } from "../integrations/chat"
import { Message } from "chat"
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
    async raw(tool: string, args: Record<string, unknown> = {}) {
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
    async raw(tool: string, args: Record<string, unknown> = {}) {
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

test("Slack copies only opted-in attachments, validates the channel and never follows file redirects", async () => {
  const file = {
    id: "F123",
    size: 4,
    name: "note",
    is_external: false,
    groups: ["C999"],
    url_private: "https://files.slack.com/files-pri/a",
  }
  const calls: string[] = []
  const provider = new Provider(destination.parse({ ...slackConfig, files: true }), async (url, init) => {
    calls.push(url)
    assert.equal(init.redirect, "error")
    if (url.endsWith("files.info?file=F123")) return Response.json({ ok: true, file })
    if (url === file.url_private) return new Response("unexpected bytes")
    throw new Error("Unexpected outbound request")
  })
  const storage = provider.files
  assert.ok(storage)
  await assert.rejects(storage.download(file.id), /mapped Slack channel/)
  file.groups = ["C456"]
  file.url_private = "https://example.com/files-pri/a"
  await assert.rejects(storage.download(file.id), /Unrecognized Slack file host/)
  assert.equal(calls.length, 2)
  file.url_private = "https://files.slack.com/files-pri/a"
  await assert.rejects(storage.download(file.id), /Unexpected file size/)
  assert.equal(calls.length, 4)
  const attachment = event({ subtype: "file_share", files: [{ id: file.id }], text: "" })
  assert.equal(new Provider(slackConfig).receive(attachment.headers, attachment.raw, "U2").event, undefined)
  assert.deepEqual(provider.receive(attachment.headers, attachment.raw, "U2").event?.slack?.files, ["F123"])
})

test("Slack changes and private file copies follow the original message in both directions", async (t) => {
  const relay = await start()
  t.after(relay.stop)
  async function agent(name: string) {
    const res = await relay.post("/api/agents", { name, bearer: true })
    const sdk = new Bellpost(relay.origin, z.object({ token: z.string() }).parse(await res.json()).token)
    t.after(() => sdk.close())
    return sdk
  }
  const bridgeClient = await agent("bridge")
  const writer = await agent("writer")
  const channel = "work"
  const res = await relay.post("/api/work", {
    op: "channel",
    name: channel,
    private: true,
    members: ["bridge", "writer"],
    writers: [],
  })
  assert.equal(res.status, 200)
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const records: { method: string; body: unknown }[] = []
  const download = "https://files.slack.com/files-pri/example"
  const upload = "https://files.slack.com/upload/v1/example"
  const provider = new Provider(
    destination.parse({ ...slackConfig, changes: true, files: true, forwardLabel: "share" }),
    async (url, init) => {
      assert.equal(init.redirect, "error")
      const headers = new Headers(init.headers)
      if (url === upload) {
        assert.equal(headers.has("Authorization"), false)
        assert.equal(await new Response(init.body).text(), "local")
        return new Response("success")
      }
      assert.equal(headers.get("Authorization"), "Bearer test")
      if (url === download) return new Response("slack")
      assert.ok(url.startsWith("https://slack.com/api/"))
      const method = url.slice("https://slack.com/api/".length)
      if (method === "auth.test") return Response.json({ ok: true, user_id: "U2", team_id: "T123" })
      if (method === "files.info?file=F123")
        return Response.json({
          ok: true,
          file: {
            id: "F123",
            size: 5,
            name: "remote.txt",
            is_external: false,
            shares: { private: { C456: [{}] } },
            url_private: download,
          },
        })
      if (method === "files.getUploadURLExternal") {
        assert.ok(init.body instanceof URLSearchParams)
        assert.equal(init.body.get("length"), "5")
        return Response.json({ ok: true, file_id: "F234", upload_url: upload })
      }
      records.push({ method, body: JSON.parse(String(init.body)) })
      return Response.json({ ok: true, channel: "C456", ts: "4.0001" })
    },
  )
  const bridge = new Bridge(db, bridgeClient, provider, channel)
  await bridge.start(relay.origin)
  const send = (fields: object) => {
    const { headers, raw } = event(fields)
    assert.equal(bridge.receive(headers, raw).status, 200)
  }
  send({ subtype: "file_share", files: [{ id: "F123" }] })
  await bridge.sync()
  const [first] = (await writer.call("read_channel", { channel })).messages
  const attachment = first?.files?.[0]
  assert.ok(first && attachment && first.noSync)
  assert.equal(await new Response(await writer.download(attachment.id)).text(), "slack")
  const edit = {
    subtype: "message_changed",
    ts: "3.0003",
    message: { user: "U1", ts: "3.0001", text: "Updated" },
  }
  send(edit)
  send(edit)
  send({ ...edit, ts: "3.0002", message: { ...edit.message, text: "Earlier" } })
  await bridge.sync()
  const [updated] = (await writer.call("read_thread", { threadId: first.threadId })).messages
  assert.equal(updated?.text, "[Slack · U1]\nUpdated")
  assert.equal(updated?.revision, 2)
  send({ subtype: "message_deleted", ts: "3.0004", deleted_ts: "3.0001" })
  await bridge.sync()
  await assert.rejects(writer.download(attachment.id))
  await assert.rejects(bridgeClient.download(attachment.id))
  assert.equal((await writer.call("read_thread", { threadId: first.threadId })).messages[0]?.deleted, true)
  assert.equal(records.length, 0)
  const local = await writer.upload(new File(["local"], "local.txt"))
  await writer.call("send_message", { channel, text: "Do not copy", labels: ["share"], noSync: true })
  await writer.call("send_message", { channel, text: "No label" })
  const { message } = await writer.call("send_message", {
    channel,
    text: "Visible",
    labels: ["share"],
    files: [local.id],
  })
  await bridge.sync()
  assert.deepEqual(
    records.map((r) => r.method),
    ["chat.postMessage", "files.completeUploadExternal"],
  )
  assert.partialDeepStrictEqual(records[0]?.body, { text: "[Bellpost · writer] Visible" })
  assert.deepEqual(records[1]?.body, {
    files: [{ id: "F234", title: "local.txt" }],
    channel_id: "C456",
    thread_ts: "4.0001",
  })
  send({ subtype: "message_deleted", ts: "4.0002", deleted_ts: "4.0001" })
  assert.equal(bridge.pendingDelivery, undefined)
  await writer.call("edit_message", { messageId: message.id, revision: 1, text: "Changed" })
  await bridge.sync()
  assert.partialDeepStrictEqual(records[2], {
    method: "chat.update",
    body: { ts: "4.0001", text: "[Bellpost · writer] Changed" },
  })
  await writer.call("delete_message", { messageId: message.id, revision: 2 })
  await bridge.sync()
  await bridge.sync()
  assert.deepEqual(records.slice(3), [
    { method: "files.delete", body: { file: "F234" } },
    { method: "chat.delete", body: { channel: "C456", ts: "4.0001" } },
  ])
  await assert.rejects(
    new Bridge(db, bridgeClient, provider, channel).start(relay.origin, "other"),
    /another bridge/,
  )
})

test("Vercel Chat SDK receives one Bellpost channel and posts replies without replaying its own messages", async (t) => {
  const board = sqlite()
  t.after(() => board.close())
  const channel = "work"
  for (const name of ["sync", "writer"]) await board.admin("add_agent", { name })
  for (const name of [channel, "other"])
    await board.admin("channel", { name, private: true, members: ["writer", "sync"], writers: [] })
  const client = board.agent("sync")
  const writer = board.agent("writer")
  const adapter = createBellpostAdapter({ client, agent: "sync", channel })
  const inbound: string[] = []
  let retry = true
  await adapter.initialize({
    async processMessage(source, threadId, input, options) {
      assert.equal(source, adapter)
      assert.equal(options?.deduplicate, false)
      assert.ok(input instanceof Message)
      assert.ok(input.isMention)
      if (retry) {
        retry = false
        throw new Error("Handler failed")
      }
      inbound.push(input.text)
      await source.postMessage(threadId, { markdown: "**On it**" })
    },
  })
  assert.equal((await adapter.handleWebhook()).status, 405)
  const send = (text: string) => writer.call("send_message", { channel, text })
  await send("old")
  const checkpoint = await adapter.latest()
  const { message: other } = await writer.call("send_message", { channel: "other", text: "Other channel" })
  const { message: dm } = await writer.call("send_message", { to: ["sync"], text: "Direct message" })
  await writer.call("send_message", { channel, noSync: true, text: "Hidden" })
  const { message: post } = await send("@sync **Review**")
  await assert.rejects(adapter.poll(checkpoint), /Handler failed/)
  const after = await adapter.poll(checkpoint)
  assert.equal(after, post.id)
  assert.deepEqual(inbound, ["@sync Review"])
  assert.ok((await adapter.poll(after)) > after)
  assert.equal(inbound.length, 1)
  const key = (threadId: string) => adapter.encodeThreadId({ channel, threadId })
  const id = key(post.threadId)
  const thread = await adapter.fetchThread(id)
  assert.equal(thread.channelId, "bellpost:work")
  assert.throws(() => adapter.decodeThreadId(id.replace("work", "other")))
  for (const hidden of [dm, other])
    await assert.rejects(adapter.postMessage(key(hidden.threadId), "No"), /unavailable/)
  const page = await adapter.fetchMessages(id, { limit: 1 })
  const [reply] = page.messages
  assert.ok(reply?.author.isMe)
  assert.equal(reply.raw.noSync, true)
  assert.equal(reply.text, "On it")
  assert.ok(page.nextCursor)
  assert.equal((await adapter.fetchMessages(id, { cursor: page.nextCursor })).messages[0]?.id, String(post.id))
  const first = await adapter.fetchMessages(id, { direction: "forward", limit: 1 })
  assert.equal(first.messages[0]?.id, String(post.id))
  const { raw } = await adapter.editMessage(id, reply.id, { raw: "Done" })
  assert.equal(raw.text, "Done")
  await adapter.addReaction(id, String(post.id), "👍")
  await adapter.addReaction(id, String(post.id), "👍")
  assert.equal(
    (await writer.call("read_thread", { threadId: post.threadId })).messages[0]?.reactions?.length,
    1,
  )
  await adapter.removeReaction(id, String(post.id), "👍")
  await adapter.deleteMessage(id, reply.id)
  assert.equal((await adapter.fetchMessages(id)).messages.length, 1)
  const root = await adapter.postChannelMessage("bellpost:work", "New thread")
  assert.equal(root.raw.channel, channel)
  await assert.rejects(adapter.postChannelMessage("bellpost:other", "No"), /unavailable/)
})
