import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { after, before, beforeEach, test } from "node:test"
import { build } from "esbuild"
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare"

const dot = "https://chatgpt.com/test-events"
const grok = "https://api2.cursor.sh/automations/webhook/example"
const key = Buffer.alloc(32, 1)
const rotated = Buffer.alloc(32, 2)
const params = (url = dot, bytes = key) => ({
  name: "new_message",
  arguments: {},
  delivery: { mode: "webhook", url, secret: "whsec_" + bytes.toString("base64") },
})

const calls: { url: string; body: string; headers: Record<string, string> }[] = []
let status = 200
let worker: Miniflare
let fixture = 0

before(async () => {
  // Exercise the real Durable Object SQLite implementation. All outgoing requests
  // are intercepted here, never sent to an agent provider.
  const bundle = await build({
    bundle: true,
    write: false,
    format: "esm",
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { Wake } from "./src/wake";
        export class Fixture {
          constructor(ctx) {
            this.sql = ctx.storage.sql;
            this.wake = new Wake(this.sql);
          }
          async fetch(request) {
            const [action, ...args] = await request.json();
            try {
              let checks = 0;
              if (action === "due") this.sql.exec("UPDATE wake_outbox SET due=0");
              else if (action === "expire") this.sql.exec("UPDATE wake_routes SET expires=0");
              else if (action === "restart") this.wake = new Wake(this.sql);
              else if (action === "revoked") {
                return Response.json(await this.wake.events(...args, () => ++checks < 3));
              } else {
                if (action === "events") args.push(() => true);
                return Response.json((await this.wake[action](...args)) ?? null);
              }
              return Response.json(null);
            } catch (error) {
              return Response.json({ error: error.reason ?? error.message }, { status: 400 });
            }
          }
        }
        export default { fetch(req, env) { return env.FIXTURE.getByName(new URL(req.url).pathname).fetch(req) } }
      `,
    },
  })
  const output = bundle.outputFiles[0]
  assert.ok(output)
  worker = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      modules: true,
      script: output.text,
      compatibilityDate: "2026-12-01",
      durableObjects: { FIXTURE: { className: "Fixture", useSQLite: true } },
      async outboundService(request) {
        const body = await request.text()
        calls.push({ url: request.url, body, headers: Object.fromEntries(request.headers) })
        const { challenge } = JSON.parse(body)
        if (status === 307) return Response.redirect("https://fixture.test/other", 307)
        return Response.json({ challenge: request.url === dot ? challenge : "wrong" }, { status })
      },
    }),
  )
})

beforeEach(() => {
  fixture++
  calls.length = 0
  status = 200
})
after(async () => {
  await worker?.dispose()
})

async function run(...args: unknown[]) {
  const response = await worker.dispatchFetch("https://fixture.test/" + fixture, {
    method: "POST",
    body: JSON.stringify(args),
  })
  const text = await response.text()
  assert.ok(response.ok, text)
  return JSON.parse(text)
}

function verifySignature(index: number, keys: Buffer[]) {
  const call = calls[index]
  assert.ok(call)
  const id = call.headers["webhook-id"]
  const timestamp = call.headers["webhook-timestamp"]
  assert.ok(id && timestamp)
  const expected = keys.map(
    (secret) => "v1," + createHmac("sha256", secret).update(`${id}.${timestamp}.${call.body}`).digest("base64"),
  )
  assert.equal(call.headers["webhook-signature"], expected.join(" "))
  return JSON.parse(call.body)
}

test("Dot verifies the challenge, caches it, rotates keys and delivers stable signed metadata on retry", async () => {
  const list = await run("events", "dot", "events/list", {})
  assert.equal(list.events[0].name, "new_message")
  const first = await run("events", "dot", "events/subscribe", params())
  assert.equal(verifySignature(0, [key]).type, "verification")
  assert.equal(first.id, calls[0]?.headers["x-mcp-subscription-id"])
  assert.equal((await run("events", "dot", "events/subscribe", params())).id, first.id)
  assert.equal(calls.length, 1)
  await run("enqueue", "dot", 41, "thread")
  await run("restart")
  assert.equal((await run("events", "dot", "events/subscribe", params(dot, rotated))).id, first.id)
  verifySignature(1, [rotated])
  status = 503
  await run("flush")
  const event = verifySignature(2, [rotated, key])
  assert.deepEqual(event.data, { messageId: 41, threadId: "thread" })
  assert.equal(event.eventId, calls[2]?.headers["webhook-id"])
  assert.ok((await run("next")) > Date.now())
  await run("due")
  status = 200
  await run("flush")
  assert.equal(calls[3]?.body, calls[2]?.body)
  assert.equal(await run("next"), null)
  await run("enqueue", "dot", 42, "thread")
  const stop = { name: "new_message", delivery: { mode: "webhook", url: dot } }
  await run("events", "dot", "events/unsubscribe", stop)
  await run("events", "dot", "events/unsubscribe", stop)
  assert.equal(await run("next"), null)
  assert.equal((await run("status", "dot")).subscribed, false)
})

test("Invalid destination, malformed signing key, failed challenge, revocation and expiration all fail closed", async () => {
  await assert.rejects(run("hook", "bot", "https://elsewhere.test/hooks", "abc"), /Routine POST/)
  await assert.rejects(
    run("events", "dot", "events/subscribe", params("https://chatgpt.com.example.net")),
    /Only OpenAI/,
  )
  await assert.rejects(run("events", "dot", "events/subscribe", params(dot, Buffer.alloc(22))), /whsec_/)
  assert.equal(calls.length, 0)
  await assert.rejects(run("events", "dot", "events/subscribe", params(dot + "2")), /challenge_failed/)
  await assert.rejects(run("revoked", "dot", "events/subscribe", params()), /revoked/)
  assert.equal((await run("status", "dot")).subscribed, false)
  await run("events", "dot", "events/subscribe", params())
  await run("enqueue", "dot", 43, "thread")
  await run("expire")
  const size = calls.length
  await run("flush")
  assert.equal(calls.length, size)
  assert.equal(await run("next"), null)
})

test("Callback verification rejects redirects and expired destinations retire pending events", async () => {
  status = 307
  await assert.rejects(run("events", "dot", "events/subscribe", params()), /challenge_failed/)
  assert.equal(calls.length, 1)
  status = 200
  await run("events", "dot", "events/subscribe", params())
  await run("enqueue", "dot", 44, "thread")
  status = 410
  await run("flush")
  assert.equal(await run("next"), null)
  assert.equal((await run("status", "dot")).subscribed, false)
})

test("Grok delivers with the Routine key, caps retries and cancels pending sends on pause or removal", async () => {
  await run("hook", "bot", grok, "example-key")
  await run("enqueue", "elsewhere", 1, "thread")
  assert.equal(await run("next"), null)
  await run("enqueue", "bot", 1, "thread")
  status = 429
  for (let i = 0; i < 6; i++) {
    await run("due")
    await run("flush")
  }
  assert.equal(calls.length, 5)
  assert.equal(calls[0]?.headers.authorization, "Bearer example-key")
  assert.equal(await run("next"), null)
  status = 413
  await run("enqueue", "bot", 2, "thread")
  await run("flush")
  assert.equal(await run("next"), null)
  await run("enqueue", "bot", 3, "thread")
  await run("pause")
  assert.equal(await run("next"), null)
  await run("enqueue", "bot", 4, "thread")
  await run("clear", "bot")
  assert.equal(await run("next"), null)
  assert.equal((await run("status", "bot")).webhook, false)
})
