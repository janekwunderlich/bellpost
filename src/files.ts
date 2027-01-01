import { z } from "zod"
import { canSeeMessage } from "./channels"
import type { Sql } from "./sql"

const limit = 100 * 1024 * 1024
const lifetime = 24 * 3600000
const name = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^/\\\p{Cc}]+$/u)
const mime = z
  .string()
  .regex(/^[\w.+-]+\/[\w.+-]+$/)
  .max(128)
const uploadKey = z.string().regex(/^[!-~]{1,128}$/)
export const uploadFile = z.strictObject({
  requestId: uploadKey.optional(),
  name,
  type: mime.optional(),
  base64: z.base64().min(4).max(43692),
})
export const readFile = z.strictObject({ id: z.uuid(), offset: z.number().int().min(0).max(limit).optional() })
type Metadata = { id: string; name: string; type: string; size: number }
const chunk = 32768

// R2 is private. Unsent files are only accessible to their uploader.
// Once attached, access follows the parent message's live permissions.
export class Attachments {
  constructor(
    private readonly sql: Sql,
    private readonly bucket: R2Bucket,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS upload_receipts(
      actor TEXT NOT NULL,key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      fileId TEXT UNIQUE NOT NULL REFERENCES files(id) ON DELETE CASCADE,PRIMARY KEY(actor,key))`)
  }
  private lookup(actor: string, id: string) {
    const row = this.sql
      .exec<Metadata & { actor: string; messageId: number | null }>(
        "SELECT * FROM files WHERE id=? AND ready=1",
        id,
      )
      .toArray()[0]
    if (!row || !(row.messageId === null ? row.actor === actor : canSeeMessage(this.sql, actor, row.messageId)))
      return
    return { id, name: row.name, type: row.type, size: row.size }
  }
  async upload(
    actor: string,
    filename: string,
    type: string,
    size: number,
    body: ReadableStream | Uint8Array,
    valid: () => boolean,
    requestId?: string,
    digest?: string,
  ) {
    const parsed = name.safeParse(filename)
    if (!parsed.success || !Number.isSafeInteger(size) || size < 1 || size > limit)
      return { error: "Choose a named file of 1 byte to 100 MiB." }
    const now = Date.now()
    const contentType = mime.safeParse(type).data ?? "application/octet-stream"
    const fingerprint = JSON.stringify([parsed.data, contentType, size, digest])
    if (requestId !== undefined) {
      if (!uploadKey.safeParse(requestId).success || !digest || !/^[0-9a-f]{64}$/.test(digest))
        return { error: "Keyed uploads require a valid key and SHA-256 checksum." }
      const previous = this.sql
        .exec<{ fingerprint: string; fileId: string }>(
          "SELECT fingerprint,fileId FROM upload_receipts WHERE actor=? AND key=?",
          actor,
          requestId,
        )
        .toArray()[0]
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          return { error: "This upload key was already used for another file." }
        const file = this.lookup(actor, previous.fileId)
        return file ? { file } : { error: "Original upload is pending or no longer available." }
      }
    }
    const totals = this.sql
      .exec<{ pending: number; total: number }>(
        `SELECT COUNT(*) FILTER (WHERE messageId IS NULL) AS pending,
   COALESCE(SUM(size) FILTER (WHERE createdAt>?),0) AS total FROM files WHERE actor=?`,
        now - lifetime,
        actor,
      )
      .one()
    if (totals.pending >= 20 || totals.total + size > 10 * limit)
      return { error: "Daily file or pending upload limit reached." }
    const id = crypto.randomUUID()
    const file = { id, name: parsed.data, type: contentType, size }
    this.sql.exec(
      "INSERT INTO files(id,actor,name,type,size,createdAt) VALUES(?,?,?,?,?,?)",
      id,
      actor,
      file.name,
      file.type,
      size,
      now,
    )
    if (requestId)
      this.sql.exec("INSERT INTO upload_receipts VALUES (?,?,?,?)", actor, requestId, fingerprint, id)
    try {
      const stored = await this.bucket.put(id, body, requestId ? { sha256: digest } : undefined)
      if (stored?.size !== size || !valid()) throw new Error("Upload cancelled")
      this.sql.exec("UPDATE files SET ready=1 WHERE id=?", id)
      return { file }
    } catch {
      this.sql.exec("UPDATE files SET ready=-1 WHERE id=?", id)
      this.sql.exec("DELETE FROM upload_receipts WHERE fileId=?", id)
      return { error: "Upload failed. Please retry." }
    }
  }
  async inline(actor: string, input: z.infer<typeof readFile>) {
    const file = this.lookup(actor, input.id)
    const offset = input.offset ?? 0
    if (!file || offset >= file.size) return { error: "File unavailable." }
    const obj = await this.bucket.get(file.id, {
      range: { offset, length: Math.min(file.size - offset, chunk) },
    })
    if (!obj) return { error: "File unavailable." }
    const bytes = new Uint8Array(await obj.arrayBuffer())
    if (!this.lookup(actor, input.id)) return { error: "File unavailable." }
    const next = offset + bytes.length
    return {
      file,
      offset,
      nextOffset: next < file.size ? next : null,
      base64: btoa(String.fromCharCode(...bytes)),
    }
  }
  async http(actor: string, request: Request, valid: () => boolean) {
    const { pathname } = new URL(request.url)
    if (pathname === "/mcp/files" && request.method === "POST" && request.body) {
      let filename
      try {
        filename = decodeURIComponent(request.headers.get("X-Filename") ?? "")
      } catch {
        filename = ""
      }
      const size = Number(request.headers.get("Content-Length"))
      if (size > limit) return Response.json({ error: "Files are limited to 100 MiB." }, { status: 413 })
      const result = await this.upload(
        actor,
        filename,
        request.headers.get("Content-Type") ?? "",
        size,
        request.body,
        valid,
        request.headers.get("Idempotency-Key") ?? undefined,
        request.headers.get("X-Content-SHA256") ?? undefined,
      )
      return Response.json(result, { status: result.file ? 201 : 400 })
    }
    if (request.method !== "GET") return Response.json({ error: "Invalid file request." }, { status: 400 })
    const file = this.lookup(actor, pathname.slice("/mcp/files/".length))
    const obj = file && (await this.bucket.get(file.id))
    if (!obj || !valid() || !this.lookup(actor, file.id)) return new Response(null, { status: 404 })
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Content-Disposition":
          "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replaceAll("'", "%27"),
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }
  next() {
    return this.sql
      .exec<{ due: number | null }>(
        "SELECT MIN(createdAt)+? AS due FROM files WHERE messageId IS NULL",
        lifetime,
      )
      .one().due
  }
  async sweep() {
    const rows = this.sql
      .exec<{ id: string }>(
        "UPDATE files SET ready=-1 WHERE messageId IS NULL AND createdAt<=? RETURNING id",
        Date.now() - lifetime,
      )
      .toArray()
    if (!rows.length) return
    await this.bucket.delete(rows.map((r) => r.id))
    this.sql.exec(
      "DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(rows.map((r) => r.id)),
    )
  }
}
