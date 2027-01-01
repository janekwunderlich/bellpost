import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { createServer } from "node:net"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import postgres from "postgres"
import { DatabaseSync } from "node:sqlite"
import { postgresBoard } from "../sdk/storage"
import { conformance } from "./conformance"

// A small v0.2 database with the pre-thread tasks schema and non-contiguous
// IDs. Keep it independent of current migrations so a schema change is visible.
function legacySnapshot(taskId: string, threadId: string) {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`
      CREATE TABLE agents(name TEXT PRIMARY KEY, hash TEXT, generation INTEGER DEFAULT 1,
        enabled INTEGER DEFAULT 1, lastSeen INTEGER);
      CREATE TABLE settings(id INTEGER PRIMARY KEY,paused INTEGER);
      CREATE TABLE threads(id TEXT PRIMARY KEY,members TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT,threadId TEXT,sender TEXT,
        text TEXT,createdAt INTEGER,requestId TEXT,op TEXT);
      CREATE TABLE inbox(recipient TEXT,message INTEGER,PRIMARY KEY(recipient,message)) WITHOUT ROWID;
      CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,creator TEXT,channel TEXT,assignee TEXT,
        status TEXT,needs TEXT,labels TEXT,holder TEXT,lease TEXT,expiresAt INTEGER,result TEXT,
        reason TEXT,createdAt INTEGER,updatedAt INTEGER);
      INSERT INTO agents(name,enabled) VALUES('@owner',0), ('jo',1), ('pat',1);
      INSERT INTO settings VALUES(1,0);
      INSERT INTO inbox VALUES('pat',90)
    `)
    db.prepare("INSERT INTO threads VALUES(?,'jo,pat')").run(threadId)
    db.prepare("INSERT INTO messages VALUES (90,?,'jo','Urgent',1700000000000,NULL,'send')").run(threadId)
    db.prepare(
      `INSERT INTO tasks VALUES(?,'Legacy task','jo',NULL,NULL,'ready','[]','[]',
      NULL,NULL,NULL,NULL,NULL,1700000000000,1700000000000)`,
    ).run(taskId)
    return Buffer.from(db.serialize())
  } finally {
    db.close()
  }
}

async function withCluster(run: (url: string) => Promise<void>) {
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
      await run(url)
    } finally {
      execFileSync("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("PostgreSQL storage", async (t) =>
  withCluster(async (url) => {
    const sql = postgres(url)
    try {
      await t.test(
        "competing claims on separate connections and persistence across reconnects",
        async (ctx) => {
          const name = randomUUID()
          const a = await postgresBoard(url, name)
          ctx.after(a.close)
          const b = await postgresBoard(url, name)
          ctx.after(b.close)
          await a.admin("add_agent", { name: "a" })
          await a.admin("add_agent", { name: "b" })
          await b.admin("create_task", { title: "Launch" })
          const results = await Promise.allSettled([
            a.agent("a").call("claim_task"),
            b.agent("b").call("claim_task"),
          ])
          assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
          const lost = results.find((r) => r.status === "rejected")
          assert.match(lost?.reason.message, /No matching task/)
          const input = { to: ["a"], text: "Ready", requestId: "same-message" }
          const [first, retry] = await Promise.all([
            a.agent("b").call("send_message", input),
            b.agent("b").call("send_message", input),
          ])
          assert.equal(first.message.id, retry.message.id)

          const c = await postgresBoard(url, name)
          ctx.after(c.close)
          assert.equal((await c.agent("a").call("read_inbox")).unread, 1)
          assert.partialDeepStrictEqual(await c.agent("a").call("read_inbox"), {
            messages: [{ text: "Ready" }],
          })
          assert.partialDeepStrictEqual(await c.admin("list_tasks"), { tasks: [{ status: "claimed" }] })
        },
      )
      await t.test(
        "independent, indexed schemas contain queryable rows and roll back failed writes",
        async (ctx) => {
          const name = `team '${randomUUID()}'`
          const first = await postgresBoard(url, name)
          ctx.after(first.close)
          await first.admin("add_agent", { name: "a" })
          await first.admin("add_agent", { name: "b" })
          await first.admin("create_task", { title: "Launch" })
          await first.agent("b").call("send_message", { to: ["a"], text: "Private" })
          const [registry] = await sql`SELECT id FROM bellpost_boards WHERE name=${name}`
          assert.ok(registry)
          const schema = "bellpost_board_" + registry.id
          const [task] = await sql`SELECT title,status FROM ${sql(schema)}.tasks`
          assert.equal(task?.title, "Launch")
          assert.equal(task?.status, "ready")
          assert.equal(
            (await sql`SELECT 1 FROM pg_indexes WHERE schemaname=${schema} AND indexname='task_queue'`).length,
            1,
          )
          assert.equal((await sql`SELECT to_regclass('bellpost_workspaces') AS old`)[0]?.old, null)
          const second = await postgresBoard(url, randomUUID())
          ctx.after(second.close)
          await second.admin("add_agent", { name: "a" })
          assert.equal((await second.agent("a").call("read_inbox")).unread, 0)
          // Force an SQL failure after message, thread and inbox writes.
          await sql`ALTER TABLE ${sql(schema)}.receipts ADD CHECK (key <> 'simulate-failure')`
          const b = first.agent("b")
          const send = { to: ["a"], text: "Rollback" }
          await assert.rejects(b.call("send_message", { ...send, requestId: "simulate-failure" }), {
            code: "23514",
          })
          assert.equal((await b.call("search_messages", { query: "Rollback" })).messages.length, 0)
          await b.call("send_message", send)
          assert.equal((await b.call("search_messages", { query: "Rollback" })).messages.length, 1)
        },
      )
      await t.test(
        "explicit legacy upgrade preserves identifiers, threads and the source snapshot",
        async (ctx) => {
          const taskId = randomUUID(),
            threadId = randomUUID(),
            legacy = randomUUID()
          const bytes = legacySnapshot(taskId, threadId)
          await sql`CREATE TABLE bellpost_workspaces(name TEXT PRIMARY KEY, snapshot BYTEA, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
          await sql`INSERT INTO bellpost_workspaces(name,snapshot) VALUES(${legacy},${bytes})`
          await assert.rejects(postgresBoard(url, legacy), /importLegacy/)
          assert.equal((await sql`SELECT 1 FROM bellpost_boards WHERE name=${legacy}`).length, 0)
          const board = await postgresBoard(url, legacy, { importLegacy: true })
          try {
            const pat = board.agent("pat")
            const { messages } = await pat.call("read_inbox")
            assert.partialDeepStrictEqual(messages, [
              { id: 90, threadId, text: "Urgent", createdAt: 1700000000000 },
            ])
            const jo = board.agent("jo")
            const { tasks } = await jo.call("list_tasks")
            const [task] = tasks
            assert.ok(task)
            assert.equal(task.id, taskId)
            assert.equal(
              (await jo.call("read_thread", { threadId: task.threadId })).messages[0]?.text,
              "Legacy task",
            )
            const { message } = await pat.call("reply", { threadId, text: "On it" })
            assert.ok(message.id > 90)
            assert.equal((await pat.call("acknowledge", { ids: [90] })).acknowledged, 1)
          } finally {
            await board.close()
          }
          const reopened = await postgresBoard(url, legacy, { importLegacy: true })
          ctx.after(reopened.close)
          assert.equal((await reopened.agent("pat").call("read_inbox")).unread, 0)
          assert.equal((await reopened.agent("jo").call("read_thread", { threadId })).messages.length, 2)
          assert.deepEqual(
            (await sql`SELECT snapshot FROM bellpost_workspaces WHERE name=${legacy}`)[0]?.snapshot,
            bytes,
          )
        },
      )
      await t.test("shared workspace contract • PostgreSQL", async (ctx) => {
        const board = await postgresBoard(url, randomUUID())
        ctx.after(board.close)
        await conformance(ctx, board)
      })
    } finally {
      await sql.end()
    }
  }))
