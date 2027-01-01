import { DatabaseSync } from "node:sqlite"
import { agentName } from "../src/channels"
import { BellpostError, decode, type Arguments, type Output, type ToolName } from "../src/protocol"
import { owner, type Sql } from "../src/sql"
import { type Backend, engine, type Fields } from "./storage-engine"

// A trusted process controls identity selection here. This is not an HTTP handler.
function board(backend: Backend) {
  const command = async (actor: string, tool: string, args: Fields = {}) => {
    const result = await backend.run({ actor, tool, args })
    if (typeof result.error === "string")
      throw new BellpostError({
        code: typeof result.code === "string" ? result.code : "rejected",
        message: result.error,
      })
    return result
  }
  return {
    admin: (tool: string, args?: Fields) => command(owner, tool, args),
    agent(name: string) {
      const actor = agentName.parse(name)
      const raw = (tool: string, args?: Fields) => command(actor, tool, args)
      return {
        raw,
        async call<K extends Exclude<ToolName, "upload_file" | "read_file">>(
          tool: K,
          ...args: Arguments<K>
        ): Promise<Output<K>> {
          return decode(tool, await raw(tool, args[0]))
        },
      }
    },
    tick: () => command(owner, "tick"),
    close: backend.close,
  }
}

function connection(db: DatabaseSync): Sql {
  return {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      let rows: T[] = []
      let rowsWritten = 0
      if (query.trimStart().startsWith("CREATE ")) db.exec(query)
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

export function sqlite(path = ":memory:") {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON")
  function transaction<T>(run: () => T) {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = run()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  try {
    const execute = transaction(() => engine(connection(db)))
    return board({
      async run(request) {
        return transaction(() => execute(request))
      },
      async close() {
        db.close()
      },
    })
  } catch (error) {
    db.close()
    throw error
  }
}

export async function postgresBoard(url: string, name = "default", options: { importLegacy?: boolean } = {}) {
  const { connect } = await import("./storage-postgres")
  return board(await connect(url, name, options.importLegacy === true))
}
