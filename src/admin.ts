import { exports as worker } from "cloudflare:workers"
import { z } from "zod"
import { hash, hex } from "./tokens"
import { agentName } from "./messages"
import { workCommand } from "./workspace"
import type { Change } from "./room"

export function room() {
  return worker.Room.getByName("workspace")
}
export const tokenHash = async (token: string) => hex(await hash(token))

export function sameOrigin(request: Request) {
  return request.headers.get("Origin") === new URL(request.url).origin
}

function ownerStatus(request: Request) {
  return room().ownerStatus(new URL(request.url).origin, request.headers.get("cookie") ?? "")
}
export async function isAdmin(request: Request) {
  return (await ownerStatus(request)).signedIn
}
const fail = (error: string, status = 400) => Response.json({ error }, { status })
const changes = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agents"), name: agentName, bearer: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal("rotate"), name: agentName, bearer: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal("pause"), paused: z.boolean() }),
  z.strictObject({ kind: z.literal("agent"), name: agentName, enabled: z.boolean() }),
  z.strictObject({
    kind: z.literal("hook"),
    name: agentName,
    url: z.string().max(2048),
    key: z.string().max(1024),
  }),
])

export async function admin(request: Request) {
  const kind = new URL(request.url).pathname.slice("/api/".length)
  if (request.method === "GET" && kind === "state") {
    const { mode, signedIn } = await ownerStatus(request)
    return signedIn
      ? Response.json(await room().state())
      : Response.json({ error: "Sign in to Bellpost.", mode }, { status: 401 })
  }
  if (request.method !== "POST") return fail("Expected POST.", 405)
  if (!sameOrigin(request)) return fail("Open the dashboard to make changes.", 403)
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return fail("Expected JSON.", 415)
  if (["login", "logout", "enroll", "enroll/finish", "passkey", "passkey/finish"].includes(kind))
    return room().ownerAction(request)
  if (!(await isAdmin(request))) return fail("Sign in to Bellpost.", 401)
  const data = await request.json().catch(() => null)
  if (kind === "work") {
    const input = workCommand.safeParse(data)
    if (!input.success) return fail("Invalid workspace action. Check the entered values.")
    const result = await room().command(null, input.data)
    return result.data ? Response.json(result.data) : fail(result.error ?? "Action failed.")
  }
  const parsed = changes.safeParse(data && typeof data === "object" ? { ...data, kind } : null)
  if (!parsed.success) return fail("Invalid settings. Check the entered values.")
  const change = parsed.data
  let token: string | undefined
  let command: Change
  if (change.kind === "agents" || change.kind === "rotate") {
    if (change.bearer) token = "bp_" + hex(crypto.getRandomValues(new Uint8Array(32)))
    command = { kind: change.kind, name: change.name, hash: token ? await tokenHash(token) : null }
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
