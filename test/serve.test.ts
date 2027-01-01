import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { z } from "zod"
import { Bellpost } from "../sdk/index"
import { openLocalWorker } from "../sdk/serve"

test("local Worker remembers its loopback origin, owner, agents and work across restarts", async (t) => {
  const store = await mkdtemp(join(tmpdir(), "bellpost-local-"))
  t.after(() => rm(store, { recursive: true, force: true }))
  const secret = randomBytes(32).toString("hex")
  const first = await openLocalWorker(store, secret, 0)
  const { origin, port, hostname } = await first.ready
  let token: string
  let cookie = ""
  const post = (path: string, body: unknown) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  try {
    assert.equal(hostname, "127.0.0.1")
    const page = await fetch(origin)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<title>Bellpost<\/title>/)
    assert.equal((await fetch(origin + "/app.js")).status, 200)
    const auth = await post("/api/login", { secret })
    assert.equal(auth.status, 200)
    cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? ""
    assert.ok(cookie)
    const response = await post("/api/agents", { name: "local", bearer: true })
    token = z.object({ token: z.string() }).parse(await response.json()).token
    const created = await post("/api/work", {
      op: "create_task",
      title: "Persistent task",
      assignee: "local",
    })
    assert.equal(created.status, 200)
  } finally {
    await first.dispose()
  }
  await assert.rejects(openLocalWorker(store, secret, Number(port) === 8787 ? 8788 : 8787), /tied to port/)
  const second = await openLocalWorker(store, secret)
  t.after(() => second.dispose())
  assert.equal((await second.ready).origin, origin)
  assert.equal((await fetch(origin + "/api/state", { headers: { cookie } })).status, 200)
  const client = new Bellpost(origin, token)
  t.after(() => client.close())
  assert.equal((await client.call("list_tasks")).tasks[0]?.title, "Persistent task")
})
