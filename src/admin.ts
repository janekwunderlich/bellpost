import { exports as worker } from "cloudflare:workers"
import { z } from "zod"
import { agentName } from "./messages"
import type { Change } from "./room"

export function room() {
  return worker.Room.getByName("workspace")
}
const bytes = new TextEncoder()
async function digest(text: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.encode(text)))
}
const hex = (value: Uint8Array) => Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("")
export const tokenHash = async (token: string) => hex(await digest(token))

export function sameOrigin(request: Request) {
  return request.headers.get("Origin") === new URL(request.url).origin
}

const duration = 8 * 3600
const cookieName = (req: Request) => (req.url.startsWith("https:") ? "__Host-bellpost" : "bellpost")
async function session(req: Request, secret: string, expires: number) {
  const key = await crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, bytes.encode(new URL(req.url).origin + "|" + expires))
  return expires + "." + hex(new Uint8Array(signature))
}
export async function isAdmin(request: Request, env: Env) {
  const prefix = cookieName(request) + "="
  const value = request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((c) => c.startsWith(prefix))
    ?.slice(prefix.length)
  if (!env.ADMIN_SECRET || !value || !/^\d{13}\.[a-f0-9]{64}$/.test(value)) return false
  const expires = Number(value.split(".")[0])
  return (
    expires > Date.now() &&
    crypto.subtle.timingSafeEqual(
      bytes.encode(value),
      bytes.encode(await session(request, env.ADMIN_SECRET, expires)),
    )
  )
}
function cookie(req: Request, value: string) {
  return `${cookieName(req)}=${value}; Path=/; Max-Age=${value ? duration : 0}; SameSite=Lax; HttpOnly${req.url.startsWith("https:") ? "; Secure" : ""}`
}
const fail = (error: string, status = 400) => Response.json({ error }, { status })
const changes = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agents"), name: agentName }),
  z.strictObject({ kind: z.literal("rotate"), name: agentName }),
  z.strictObject({ kind: z.literal("pause"), paused: z.boolean() }),
  z.strictObject({ kind: z.literal("agent"), name: agentName, enabled: z.boolean() }),
  z.strictObject({
    kind: z.literal("hook"),
    name: agentName,
    url: z.string().max(2048),
    key: z.string().max(1024),
  }),
])

export async function admin(request: Request, env: Env) {
  const kind = new URL(request.url).pathname.slice("/api/".length)
  if (request.method === "GET" && kind === "state") {
    return (await isAdmin(request, env))
      ? Response.json(await room().state())
      : fail("Sign in to Bellpost.", 401)
  }
  if (request.method !== "POST") return fail("Expected POST.", 405)
  if (!sameOrigin(request)) return fail("Open the dashboard to make changes.", 403)
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return fail("Expected JSON.", 415)
  const data = await request.json().catch(() => null)
  if (kind === "login" || kind === "logout") {
    let value = ""
    if (kind === "login") {
      const login = z.strictObject({ secret: z.string() }).safeParse(data)
      if (
        !env.ADMIN_SECRET ||
        !login.success ||
        !crypto.subtle.timingSafeEqual(await digest(login.data.secret), await digest(env.ADMIN_SECRET))
      )
        return fail("Incorrect administrator secret.", 401)
      value = await session(request, env.ADMIN_SECRET, Date.now() + duration * 1000)
    }
    return Response.json({ ok: true }, { headers: { "Set-Cookie": cookie(request, value) } })
  }
  if (!(await isAdmin(request, env))) return fail("Sign in to Bellpost.", 401)
  const parsed = changes.safeParse(data && typeof data === "object" ? { ...data, kind } : null)
  if (!parsed.success) return fail("Invalid settings. Check the entered values.")
  const change = parsed.data
  let token: string | undefined
  let command: Change
  if (change.kind === "agents" || change.kind === "rotate") {
    token = "bp_" + hex(crypto.getRandomValues(new Uint8Array(32)))
    command = { ...change, hash: await tokenHash(token) }
  } else command = change
  try {
    const error = await room().change(command)
    return error ? fail(error) : Response.json({ ok: true, token })
  } catch (error) {
    if (change.kind === "hook")
      return fail("Use the Routine POST address at https://api2.cursor.sh/automations/webhook/… and its key.")
    throw error
  }
}
