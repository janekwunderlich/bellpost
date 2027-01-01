import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import { Bellpost } from "../sdk/index"
import { runTask } from "../sdk/runner"
import { start } from "./harness"

async function setup(t: TestContext) {
  const { origin, post, stop } = await start()
  t.after(stop)
  const { token } = z
    .object({ token: z.string() })
    .parse(await (await post("/api/agents", { name: "worker", bearer: true })).json())
  const client = new Bellpost(origin, token)
  t.after(() => client.close())
  const { task } = await client.call("create_task", { title: "Do not execute this text", labels: ["check"] })
  async function waitForClaim() {
    for (let i = 0; i < 60; i++) {
      const rows = await client.call("list_tasks", { id: task.id, status: "claimed" })
      if (rows.tasks.length) return
      await delay(30)
    }
    assert.fail("Task was never claimed.")
  }
  return { client, task, origin, token, post, waitForClaim }
}

test("CLI runs literal argv, redacts credentials, renews and reports a summary only", async (t) => {
  const { origin, token, client, task } = await setup(t)
  const literal = "argument ; $HOME"
  const script = `
    const {BELLPOST_TASK_ID:id,BELLPOST_THREAD_ID:thread,ADMIN_SECRET:secret,BELLPOST_TOKEN:token}=process.env
    if(id!==process.argv[1] || thread!==process.argv[2] || process.argv[3]!==${JSON.stringify(literal)} || secret || token)process.exit(2)
    console.log("private output")
    setTimeout(()=>{},1300)
  `
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "sdk/cli.ts",
      "run",
      '{"labels":["check"],"leaseSeconds":1}',
      "--",
      process.execPath,
      "-e",
      script,
      task.id,
      task.threadId,
      literal,
    ],
    {
      env: {
        ...process.env,
        BELLPOST_URL: origin,
        BELLPOST_TOKEN: token,
        BELLPOST_WORKSPACE: "default",
        ADMIN_SECRET: "test",
      },
    },
  )
  assert.match(result.stdout, /private output/)
  assert.match(result.stdout, /"status":"completed"/)
  const thread = await client.call("read_thread", { threadId: task.threadId })
  assert.ok(!JSON.stringify(thread).includes("private output"))
  assert.match(JSON.stringify(thread), /Command exited successfully/)
  const { events } = await client.call("read_events", { kind: "task.renewed" })
  assert.ok(events.length >= 1)
})

test("runner validates its selection before claiming and records safe failure reasons", async (t) => {
  const { client, task } = await setup(t)
  const filter = { id: task.id }
  await assert.rejects(runTask(client, { ...filter, requestId: "replay" }, [process.execPath]))
  await assert.rejects(runTask(client, filter, []))
  const result = await runTask(client, filter, [process.execPath, "-e", "process.exit(9)"])
  assert.equal(result.exitCode, 9)
  assert.equal(result.status, "failed")
  assert.equal((await client.call("list_tasks", filter)).tasks[0]?.reason, "Command exited with status 9.")
  await client.call("update_task", { ...filter, action: "reopen" })
  const missing = await runTask(client, filter, ["/not-a-real-bellpost-executable"])
  assert.equal(missing.status, "failed")
  assert.equal(missing.exitCode, 127)
})

test("cancellation stops the command and releases a valid lease", async (t) => {
  const { client, task, waitForClaim } = await setup(t)
  const signal = new AbortController()
  const result = runTask(
    client,
    { id: task.id },
    [process.execPath, "-e", "setTimeout(()=>{},5000)"],
    signal.signal,
  )
  await waitForClaim()
  signal.abort()
  assert.partialDeepStrictEqual(await result, { status: "ready", exitCode: 130 })
})

test("revoking a claim stops the command without a stale completion", async (t) => {
  const { client, task, post, waitForClaim } = await setup(t)
  const started = Date.now()
  const result = assert.rejects(
    runTask(client, { id: task.id, leaseSeconds: 2 }, [process.execPath, "-e", "setTimeout(()=>{},8000)"]),
    /Could not renew/,
  )
  await waitForClaim()
  const response = await post("/api/work", { op: "update_task", action: "release", id: task.id })
  assert.equal(response.status, 200)
  await result
  assert.ok(Date.now() - started < 6000)
  assert.partialDeepStrictEqual((await client.call("list_tasks", { id: task.id })).tasks[0], {
    status: "ready",
    result: null,
  })
})
