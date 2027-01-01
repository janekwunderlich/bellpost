import { URL } from "node:url"
import { MessageChannel, Worker } from "node:worker_threads"
import postgres, { type TransactionSql } from "postgres"
import type { Backend, Fields, Request } from "./storage-engine"
import type { Job, Response } from "./storage-worker"
import { query } from "./storage-dialect"

// The dedicated worker runs synchronous domain code only. There is a single
// active command per handle. SQL calls are answered over its own MessagePort.
function execute(worker: Worker, tx: TransactionSql, request?: Request) {
  if (worker.threadId === -1) throw new Error("PostgreSQL workspace engine stopped.")
  const { port1, port2 } = new MessageChannel()
  const result = new Promise<Fields>((resolve, reject) => {
    port1.on("close", () => reject(new Error("PostgreSQL workspace engine stopped.")))
    port1.on("message", async (message: Response) => {
      if ("result" in message) return resolve(message.result)
      if ("error" in message) return reject(new Error(message.error))
      try {
        port1.postMessage(await query(tx, message))
      } catch (error) {
        reject(error)
      } finally {
        Atomics.store(message.done, 0, 1)
        Atomics.notify(message.done, 0)
      }
    })
    worker.postMessage({ port: port2, request } satisfies Job, [port2])
  })
  return result.finally(() => port1.close())
}

async function selectSchema(tx: TransactionSql, name: string) {
  // Even an inbox read can advance due timers and expire claims. Use the
  // registry row as the transaction mutex across all processes for this board.
  const [row] = await tx<{ id: number }[]>`SELECT id FROM bellpost_boards WHERE name=${name} FOR UPDATE`
  if (!row) throw new Error("Workspace unavailable.")
  const schema = "bellpost_board_" + row.id
  await tx`SET LOCAL search_path TO ${tx(schema)}`
  return schema
}

async function provision(tx: TransactionSql, name: string, worker: Worker, importLegacy: boolean) {
  // Serialize the initial registry DDL only. A long import must not block
  // other workspaces from opening after the registry exists.
  const [table] = await tx`SELECT to_regclass('bellpost_boards') AS registry`
  if (!table?.registry) {
    await tx`SELECT pg_advisory_xact_lock(411782, 1)`
    await tx`CREATE TABLE IF NOT EXISTS bellpost_boards(
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT UNIQUE NOT NULL)`
  }
  const [fresh] = await tx<
    { id: number }[]
  >`INSERT INTO bellpost_boards(name) VALUES(${name}) ON CONFLICT(name) DO NOTHING RETURNING id`
  let snapshot: Buffer | null = null
  if (fresh) {
    const [legacy] = await tx`SELECT to_regclass('bellpost_workspaces') AS old`
    if (legacy?.old) {
      const [old] =
        await tx`SELECT snapshot IS NOT NULL AS present FROM bellpost_workspaces WHERE name=${name} FOR UPDATE`
      if (old?.present) {
        if (!importLegacy)
          throw new Error(
            "Legacy SQLite snapshot found. Stop old clients and reopen with {importLegacy: true}.",
          )
        const [row] = await tx<
          { snapshot: Buffer }[]
        >`SELECT snapshot FROM bellpost_workspaces WHERE name=${name}`
        if (!row) throw new Error("Legacy workspace unavailable.")
        snapshot = row.snapshot
      }
    }
    await tx`CREATE SCHEMA ${tx("bellpost_board_" + fresh.id)}`
  }
  const schema = await selectSchema(tx, name)
  await execute(worker, tx)
  if (snapshot) {
    const { importSnapshot } = await import("./storage-migration")
    await importSnapshot(tx, schema, snapshot)
    await execute(worker, tx)
  }
}

export async function connect(url: string, name: string, importLegacy: boolean): Promise<Backend> {
  const db = postgres(url, {
    max: 1,
    onnotice: () => {},
    transform: {
      value: {
        from(value, column) {
          if (column.type !== 20 || value === null) return value
          const n = Number(value)
          if (!Number.isSafeInteger(n)) throw new Error("PostgreSQL integer outside the supported range.")
          return n
        },
      },
    },
  })
  const worker = new Worker(new URL("./storage-worker.ts", import.meta.url), { execArgv: [] })
  let failed: Error | undefined
  worker.on("error", (error) => {
    failed = error instanceof Error ? error : new Error("Worker failed.")
  })
  worker.on("exit", () => {
    failed ??= new Error("Workspace engine stopped.")
  })
  const close = async () => {
    try {
      await db.end()
    } finally {
      await worker.terminate()
    }
  }
  try {
    await db.begin(async (tx) => {
      if (failed) throw failed
      await provision(tx, name, worker, importLegacy)
    })
  } catch (error) {
    const cause = failed ?? error
    await close()
    throw cause
  }
  return {
    run: (request) =>
      db.begin(async (tx) => {
        if (failed) throw failed
        await selectSchema(tx, name)
        return await execute(worker, tx, request)
      }),
    close,
  }
}
