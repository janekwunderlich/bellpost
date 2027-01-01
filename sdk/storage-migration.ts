import { DatabaseSync } from "node:sqlite"
import type { TransactionSql } from "postgres"

// Run once, in the transaction creating a fresh namespace. The original
// snapshot is never edited and is never loaded during normal operations.
export async function importSnapshot(tx: TransactionSql, schema: string, snapshot: Buffer) {
  const db = new DatabaseSync(":memory:")
  try {
    db.deserialize(snapshot)
    const columns = await tx<{ table_name: string; column_name: string; is_identity: string }[]>`
      SELECT table_name,column_name,is_identity FROM information_schema.columns
      WHERE table_schema=${schema} ORDER BY ordinal_position`
    if (columns.some((c) => c.table_name === "task_migrations")) await tx`DELETE FROM task_migrations`
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
      .all()) {
      if (typeof name !== "string") throw new Error("Invalid table name.")
      const fields = columns.filter((c) => c.table_name === name && c.column_name !== "rowid")
      if (!fields.length) throw new Error("Legacy table not supported by this schema.")
      const quoted = '"' + name.replaceAll('"', '""') + '"'
      const legacy = db.prepare("SELECT * FROM " + quoted + (name === "tasks" ? " ORDER BY rowid" : ""))
      if (legacy.columns().some((column) => !fields.some((field) => field.column_name === column.name)))
        throw new Error("Unknown legacy column in " + name)
      for (const row of legacy.iterate()) {
        if (name === "agents" && row.name === "@owner") continue
        if (name === "settings") {
          await tx`UPDATE settings SET paused=${Number(row.paused)} WHERE id=1`
          continue
        }
        await tx`INSERT INTO ${tx(name)} ${tx(row)}`
      }
      if (fields.some((f) => f.column_name === "id" && f.is_identity === "YES"))
        await tx`SELECT setval(pg_get_serial_sequence(${name},'id'), COALESCE(MAX(id),1),MAX(id) IS NOT NULL) FROM ${tx(name)}`
    }
  } finally {
    db.close()
  }
}
