import { z } from "zod"
import type { Sql } from "./sql"

// A portable subset of JSON Schema. No executable predicates or external references.
const key = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/)
  .refine((k) => !["constructor", "prototype"].includes(k))
const scalar = z.union([z.string().max(4000), z.number(), z.boolean()])
export const definition = z.strictObject({
  type: z.literal("object"),
  properties: z.record(
    key,
    z.strictObject({
      type: z.enum(["string", "number", "integer", "boolean"]),
      enum: z.array(scalar).min(1).max(32).optional(),
    }),
  ),
  required: z.array(key).max(32).optional(),
  additionalProperties: z.literal(false).optional(),
})
export const schemaName = z.string().regex(/^[a-z][a-z0-9_-]{0,47}@[1-9][0-9]{0,5}$/)
export const structuredData = z.record(key, scalar)
export const registerSchema = z.strictObject({
  op: z.literal("register_schema"),
  requestId: z.string().min(1).max(128).optional(),
  name: schemaName,
  definition,
})
export function register(sql: Sql, input: z.infer<typeof registerSchema>) {
  const def = input.definition
  if (
    Object.keys(def.properties).length > 32 ||
    JSON.stringify(def).length > 4096 ||
    def.required?.some((k) => !Object.hasOwn(def.properties, k))
  )
    return { error: "Use at most 32 declared fields and a 4 KiB schema." }
  if (sql.exec("SELECT name FROM schemas").toArray().length >= 64) return { error: "Schema limit reached." }
  const result = sql.exec("INSERT OR IGNORE INTO schemas VALUES(?,?)", input.name, JSON.stringify(def))
  return result.rowsWritten ? { ok: true } : { error: "Schema exists. Choose a new version." }
}
export function schemas(sql: Sql) {
  return sql
    .exec<{ name: string; definition: string }>("SELECT * FROM schemas ORDER BY name")
    .toArray()
    .map((row) => ({ name: row.name, definition: definition.parse(JSON.parse(row.definition)) }))
}
export function validData(sql: Sql, schema?: string, data?: z.infer<typeof structuredData>) {
  if (!schema && !data) return true
  if (!schema || !data || JSON.stringify(data).length > 8192) return false
  const row = sql
    .exec<{ definition: string }>("SELECT definition FROM schemas WHERE name=?", schema)
    .toArray()[0]
  if (!row) return false
  const def = definition.parse(JSON.parse(row.definition))
  if (def.required?.some((k) => !Object.hasOwn(data, k))) return false
  return Object.entries(data).every(([k, v]) => {
    if (!Object.hasOwn(def.properties, k)) return false
    const field = def.properties[k]
    return (
      field &&
      (field.type === "integer" ? Number.isSafeInteger(v) : typeof v === field.type) &&
      (!field.enum || field.enum.includes(v))
    )
  })
}
