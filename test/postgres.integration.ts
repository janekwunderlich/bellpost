import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { createServer } from "node:net"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { postgresBoard } from "../sdk/storage"

test("Postgres serializes competing claims across two processes' connections", async () => {
  const portProbe = createServer()
  await new Promise<void>((resolve, reject) => portProbe.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = portProbe.address()
  assert.ok(address && typeof address !== "string")
  const port = address.port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const dir = await mkdtemp(join(tmpdir(), "bellpost-pg-"))
  const data = join(dir, "data")
  const password = randomBytes(32).toString("hex")
  const pwfile = join(dir, "pwfile")
  const name = randomUUID()
  try {
    await writeFile(pwfile, password + "\n", { mode: 0o600 })
    execFileSync("initdb", [
      "-D",
      data,
      "-U",
      "bellpost",
      "--locale=C",
      "-E",
      "UTF8",
      "-A",
      "scram-sha-256",
      "--pwfile",
      pwfile,
    ])
    execFileSync("pg_ctl", [
      "-D",
      data,
      "-l",
      join(dir, "postgres.log"),
      "-o",
      "-h 127.0.0.1 -p " + port + " -k ''",
      "-w",
      "start",
    ])
    try {
      const url = "postgres://bellpost:" + password + "@127.0.0.1:" + port + "/postgres"
      const a = await postgresBoard(url, name)
      const b = await postgresBoard(url, name)
      try {
        await a.admin("add_agent", { name: "a" })
        await a.admin("add_agent", { name: "b" })
        await b.admin("create_task", { title: "Launch" })
        const results = await Promise.allSettled([
          a.agent("a").call("claim_task"),
          b.agent("b").call("claim_task"),
        ])
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
        await b.agent("b").call("send_message", { to: ["a"], text: "Ready" })
      } finally {
        await Promise.all([a.close(), b.close()])
      }
      const c = await postgresBoard(url, name)
      try {
        assert.partialDeepStrictEqual(await c.agent("a").call("read_inbox"), { messages: [{ text: "Ready" }] })
        assert.partialDeepStrictEqual(await c.admin("list_tasks"), { tasks: [{ status: "claimed" }] })
      } finally {
        await c.close()
      }
    } finally {
      execFileSync("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
