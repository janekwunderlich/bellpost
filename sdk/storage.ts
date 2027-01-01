import { DatabaseSync } from "node:sqlite"
import postgres from "postgres"
import { z } from "zod"
import { agentName, channelInput } from "../src/channels"
import { registerSchema } from "../src/structured"
import { operations } from "../src/tools"
import { agentCommand, Workspace } from "../src/workspace"
import { owner, type Sql } from "../src/sql"
import type { Output } from "./index"

function connection(db: DatabaseSync): Sql {
  return {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      let rows: T[] = []
      let rowsWritten = 0
      if (query.trimStart().startsWith("CREATE TABLE")) db.exec(query)
      else {
        const statement = db.prepare(query)
        const args = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))
        // As with SqlStorage.exec<T>, each query declares its own result columns.
        if (statement.columns().length) rows = statement.all(...args) as T[]
        else rowsWritten = Number(statement.run(...args).changes)
      }
      return {
        toArray: () => rows,
        one() {
          if (rows.length !== 1 || !rows[0]) throw new Error("Expected one row.")
          return rows[0]
        },
        rowsWritten,
      }
    },
  }
}
type Run = (db: DatabaseSync) => Output
type Backend = { transaction: (run: Run) => Promise<Output>; close: () => Promise<void> }

// A trusted process controls identity selection here. This is not an HTTP handler.
function board(backend: Backend) {
  const command = async (actor: string, tool: string, args: Output = {}) => {
    const result = await backend.transaction((db) => {
      const sql = connection(db)
      const work = new Workspace(sql, {
        enqueue() {
          /* Embedded clients poll their inbox. */
        },
      })
      work.tick()
      if (actor === owner) {
        if (tool === "add_agent") {
          const { name } = z.strictObject({ name: agentName }).parse(args)
          if (sql.exec("SELECT name FROM agents WHERE enabled=1").toArray().length >= 32)
            return { error: "Agent limit reached." }
          return sql.exec("INSERT OR IGNORE INTO agents(name) VALUES(?)", name).rowsWritten
            ? { ok: true }
            : { error: "Name already taken." }
        }
        if (tool === "channel") return work.run(actor, channelInput.parse({ ...args, op: tool }))
        if (tool === "register_schema") return work.run(actor, registerSchema.parse({ ...args, op: tool }))
        if (tool === "tick") return { ok: true }
      }
      const operation = operations.find((row) => row.name === tool)
      if (!operation) throw new Error("Unknown embedded tool.")
      return work.run(actor, agentCommand.parse({ ...args, op: operation.op }))
    })
    if (typeof result.error === "string") throw new Error(result.error)
    return result
  }
  return {
    admin: (tool: string, args?: Output) => command(owner, tool, args),
    agent(name: string) {
      const actor = agentName.parse(name)
      return { call: (tool: string, args?: Output) => command(actor, tool, args) }
    },
    tick: () => command(owner, "tick"),
    close: backend.close,
  }
}

export function sqlite(path = ":memory:") {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON")
  return board({
    async transaction(run) {
      db.exec("BEGIN IMMEDIATE")
      try {
        const result = run(db)
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    },
    async close() {
      db.close()
    },
  })
}

// Postgres is the durable source of truth. A per-workspace row lock serializes
// writers across processes. SQLite runs the same rules as the Worker in memory.
export async function postgresBoard(url: string, name = "default") {
  const sql = postgres(url, { max: 4, onnotice: () => {} })
  try {
    await sql`CREATE TABLE IF NOT EXISTS bellpost_workspaces(
    name TEXT PRIMARY KEY, snapshot BYTEA, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    await sql`INSERT INTO bellpost_workspaces(name) VALUES(${name}) ON CONFLICT DO NOTHING`
  } catch (error) {
    await sql.end()
    throw error
  }
  return board({
    transaction: (run) =>
      sql.begin(async (tx) => {
        const [row] = await tx<
          { snapshot: Buffer | null }[]
        >`SELECT snapshot FROM bellpost_workspaces WHERE name=${name} FOR UPDATE`
        if (!row) throw new Error("Workspace unavailable.")
        const db = new DatabaseSync(":memory:")
        try {
          if (row.snapshot) db.deserialize(row.snapshot)
          db.exec("PRAGMA foreign_keys=ON")
          const result = run(db)
          const bytes = Buffer.from(db.serialize())
          if (!row.snapshot?.equals(bytes))
            await tx`UPDATE bellpost_workspaces SET snapshot=${bytes},updated_at=now() WHERE name=${name}`
          return result
        } finally {
          db.close()
        }
      }),
    close: () => sql.end(),
  })
}
