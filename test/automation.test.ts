import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createHmac, randomBytes } from "node:crypto"
import { Response as MockResponse } from "miniflare"
import { SignJWT, generateKeyPair, exportJWK } from "jose"
import { Effect } from "effect"
import { z } from "zod"
import { start } from "./harness"
import { Bellpost, BellpostError } from "../sdk/index"

test("named Workspaces isolate agents, files and history even with the same agent name", async (t) => {
  const { origin, stop, post, admin } = await start()
  t.after(stop)
  assert.ok((await post("/api/workspaces", { name: "lab" })).ok)
  const headers = { "Content-Type": "application/json", origin, cookie: admin, "X-Bellpost-Workspace": "lab" }
  const account = { name: "editor", bearer: true }
  const key = z.object({ token: z.string() })
  const { token } = key.parse(
    await (
      await fetch(origin + "/api/agents", { method: "POST", headers, body: JSON.stringify(account) })
    ).json(),
  )
  const main = key.parse(await (await post("/api/agents", account)).json())
  const client = new Bellpost(origin, token, "lab")
  const other = new Bellpost(origin, main.token)
  t.after(() => Promise.all([client.close(), other.close()]).then(() => {}))
  assert.equal((await Effect.runPromise(client.effect("list_agents"))).me, "editor")
  assert.ok((await client.tools()).every((tool) => tool.inputSchema && tool.outputSchema))
  const draft = new File(["Private"], "draft.md")
  const file = await client.upload(draft, "upload-one")
  assert.deepEqual(await client.upload(draft, "upload-one"), file)
  await assert.rejects(client.upload(new File(["Updated"], "draft.md"), "upload-one"))
  const inline = { name: "note.txt", base64: btoa("note"), requestId: "upload-two" }
  const result = await client.call("upload_file", inline)
  assert.deepEqual(await client.call("upload_file", inline), result)
  await client.call("send_message", { to: ["@owner"], text: "Done", files: [file.id] })
  await assert.rejects(other.download(file.id))
  assert.deepEqual((await other.call("search_messages")).messages, [])
  assert.equal((await client.call("search_messages")).messages.length, 1)
  assert.equal((await fetch(origin + "/mcp", { headers: { Authorization: "Bearer " + token } })).status, 401)
  assert.equal((await fetch(origin + "/api/state", { headers })).status, 200)
})

test("OIDC maps verified issuers, subjects and audiences to a revocable identity", async (t) => {
  const issuer = "https://issuer.example",
    jwks = issuer + "/jwks",
    audience = "bellpost",
    subject = "reviewer"
  const { privateKey, publicKey } = await generateKeyPair("ES256")
  const key = { ...(await exportJWK(publicKey)), kid: "local", alg: "ES256" }
  const config = JSON.stringify({
    identities: [{ issuer, jwks, audience, subject, name: "human", generation: 1 }],
  })
  const { origin, stop, post } = await start({
    config,
    out: async (req) => {
      assert.equal(req.url, jwks)
      return MockResponse.json({ keys: [key] })
    },
  })
  t.after(stop)
  await post("/api/agents", { name: "human" })
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: "local" })
    .setSubject(subject)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey)
  const user = new Bellpost(origin, token)
  t.after(() => user.close())
  assert.equal((await user.call("list_agents")).me, "human")
  const headers = { "Cf-Access-Jwt-Assertion": token, origin, "Content-Type": "application/json" }
  const get = () => fetch(origin + "/api/member", { headers })
  assert.equal((await get()).status, 200)
  const attempt = (op: string) =>
    fetch(origin + "/api/member", { method: "POST", headers, body: JSON.stringify({ op }) })
  assert.equal((await attempt("inbox")).status, 200)
  assert.equal((await attempt("channel")).status, 400)
  assert.equal((await fetch(origin + "/api/state", { headers })).status, 401)
  assert.ok((await post("/api/rotate", { name: "human" })).ok)
  assert.equal((await get()).status, 401)
  await assert.rejects(user.call("list_agents"))
})

test("watchers persist matching deliveries across retries and omit message contents", async (t) => {
  const secret = randomBytes(32).toString("hex")
  const calls: string[] = []
  const config = JSON.stringify({
    destinations: [{ name: "triage", url: "https://example.org/events", secret }],
  })
  const { stop, post } = await start({
    config,
    out: async (req) => {
      const body = await req.text()

      const time = req.headers.get("X-Bellpost-Timestamp")
      assert.equal(
        req.headers.get("X-Bellpost-Signature"),
        createHmac("sha256", secret)
          .update(time + "." + body)
          .digest("hex"),
      )
      calls.push(body)
      return new MockResponse(null, { status: calls.length === 1 ? 503 : 204 })
    },
  })
  t.after(stop)
  const channel = "launch"
  const action = (op: string, params: object) => post("/api/work", { op, ...params })
  assert.ok((await action("channel", { name: channel, private: true, members: [], writers: [] })).ok)
  const rule = await post("/api/watcher", {
    name: "auto",
    event: "message.posted",
    channel,
    endpoint: "triage",
    label: "review",
  })
  assert.equal(rule.status, 200, await rule.text())
  await action("send", { channel, text: "Unrelated" })
  await action("send", { channel, text: "Local only", noSync: true, labels: ["review"] })
  assert.ok((await action("send", { channel, text: "Private text", labels: ["review"] })).ok)
  const until = Date.now() + 12000
  while (calls.length < 2 && Date.now() < until) await delay(100)

  assert.equal(calls.length, 2)
  assert.equal(calls[0], calls[1])
  assert.ok(!calls[0]?.includes("Private text"))
  assert.deepEqual(JSON.parse(calls[0] ?? "{}").payload.labels, ["review"])
  assert.equal(JSON.parse(calls[0] ?? "{}").payload.id, 3)
})

test("agent capability grants separate posting, reacting, editing and managing tasks", async (t) => {
  const { origin, stop, post } = await start()
  t.after(stop)
  const { token } = z
    .object({ token: z.string() })
    .parse(await (await post("/api/agents", { name: "bot", bearer: true })).json())
  const client = new Bellpost(origin, token)
  t.after(() => client.close())
  const channel = "updates"
  await post("/api/work", {
    op: "channel",
    name: channel,
    private: true,
    members: ["bot"],
    writers: [],
    grants: [{ actor: "bot", actions: ["post"] }],
  })
  const { message } = await client.call("send_message", { channel, text: "Ready" })
  await assert.rejects(client.call("react", { messageId: message.id, emoji: "👍" }), BellpostError)
  await assert.rejects(
    client.call("edit_message", { messageId: message.id, revision: message.revision, text: "Changed" }),
  )
  await assert.rejects(client.call("create_task", { channel, title: "Review" }))
})

test("cancelling a watch stops a pending read instead of waiting for the next polling interval", async (t) => {
  const client = new Bellpost("https://example.invalid", "test")
  const abort = new AbortController()
  let entered = false
  t.mock.method(client, "raw", async (_tool: string, _args: unknown, signal: AbortSignal) => {
    entered = true
    await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  })
  const value = client.wait({ signal: abort.signal, timeoutMs: 5000 })
  assert.ok(entered)
  abort.abort()
  assert.equal(await value, null)
})
