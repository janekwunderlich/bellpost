// The engine expects synchronous Sql.exec (like Durable Objects and node:sqlite).
// Only this dedicated thread waits for SQL. postgres.js keeps the caller's event
// loop free, owns the connection, and commits or rolls back the entire command.
import { parentPort, receiveMessageOnPort, type MessagePort } from "node:worker_threads"
import type { Sql } from "../src/sql"
import type { Fields, Request } from "./storage-engine"
import "tsx/esm"
const { engine } = await import("./storage-engine.ts")

export type Query = { sql: string; bindings: SqlStorageValue[]; done: Int32Array }
export type Response = Query | { result: Fields } | { error: string }
export type Job = { port: MessagePort; request?: Request }

let active: MessagePort
const sql: Sql = {
  exec<T extends Record<string, SqlStorageValue>>(sql: string, ...bindings: SqlStorageValue[]) {
    const done = new Int32Array(new SharedArrayBuffer(4))
    active.postMessage({ sql, bindings, done } satisfies Query)
    if (Atomics.wait(done, 0, 0, 60_000) === "timed-out")
      throw new Error("Timed out waiting for the PostgreSQL connection.")
    const data: { rows: T[]; count: number } | undefined = receiveMessageOnPort(active)?.message
    if (!data) throw new Error("PostgreSQL transaction interrupted.")
    return {
      toArray: () => data.rows,
      one() {
        if (data.rows.length !== 1 || !data.rows[0]) throw new Error("Expected one row.")
        return data.rows[0]
      },
      rowsWritten: data.count,
    }
  },
}

let run: ReturnType<typeof engine>
parentPort?.on("message", ({ port, request }: Job) => {
  active = port
  try {
    if (!request) run = engine(sql)
    port.postMessage({ result: request ? run(request) : {} } satisfies Response)
  } catch (error) {
    port.postMessage({
      error: error instanceof Error ? error.message : "Workspace command failed.",
    } satisfies Response)
  } finally {
    port.close()
  }
})
