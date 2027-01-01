import { admin, room, tokenHash, sameOrigin, isAdmin } from "./admin"
import { handleMcp } from "./mcp"
import { oauth } from "./oauth"
export { Room } from "./room"

const limit = 64 * 1024

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  if (!env.ADMIN_SECRET || env.ADMIN_SECRET.trim().length < 32)
    return Response.json(
      { error: "Set ADMIN_SECRET to a random value of at least 32 characters." },
      { status: 503 },
    )
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return new Response("HTTPS required.", { status: 403 })
  const files = url.pathname === "/mcp/files" || url.pathname.startsWith("/mcp/files/")
  if (request.body && !files) {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of request.body) {
      size += chunk.byteLength
      if (size > limit) return new Response(null, { status: 413 })
      chunks.push(chunk)
    }
    request = new Request(request, { method: request.method, body: new Blob(chunks) })
  }
  if (!files && url.pathname.startsWith("/api/")) return admin(request)
  if (files || url.pathname === "/mcp") {
    if (request.headers.has("Origin") && !sameOrigin(request)) return new Response(null, { status: 403 })
    if (files && !request.headers.has("Authorization")) {
      if (request.method !== "GET" && !sameOrigin(request)) return new Response(null, { status: 403 })
      if (!(await isAdmin(request))) return new Response(null, { status: 401 })
      return room().fileRequest(request, null)
    }
    const token = request.headers.get("Authorization")?.match(/^Bearer (bp_[0-9a-f]{64})$/i)?.[1]
    if (token) {
      const grant = await room().bearer(await tokenHash(token))
      if (!grant) return new Response("Invalid agent key.", { status: 401 })
      if (files) return await room().fileRequest(request, grant)
      return handleMcp(request, grant)
    }
  }
  return oauth(request, env, ctx)
}
export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const response = await route(request, env, ctx)
      const headers = new Headers(response.headers)
      headers.set("Cache-Control", "no-store")
      headers.set("X-Content-Type-Options", "nosniff")
      return new Response(response.body, { status: response.status, headers })
    } catch {
      console.error({ event: "request_failed", method: request.method })
      return Response.json(
        { error: "Request failed." },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      )
    }
  },
} satisfies ExportedHandler<Env>
