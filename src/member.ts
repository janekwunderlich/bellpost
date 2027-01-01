import { room, sameOrigin } from "./admin"
import { federated } from "./identity"
import { agentCommand } from "./workspace"

// Participants and agents share the same domain permissions. Only owner
// sessions can reach the management API, even on an Access-protected site.
export async function member(request: Request, env: Env, workspace: string): Promise<Response> {
  const deny = () =>
    Response.json({ error: "Sign in with the identity linked to this workspace." }, { status: 401 })
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405 })
  if (
    request.method === "POST" &&
    (!sameOrigin(request) || request.headers.get("content-type")?.split(";")[0] !== "application/json")
  ) {
    return new Response(null, { status: 403 })
  }
  const grant = await federated(request, env, workspace)
  if (!grant || (workspace !== "default" && !(await room().workspaces()).includes(workspace))) return deny()
  const board = room(workspace)
  if (request.method === "GET") {
    const user = await board.participant(grant)
    return user ? Response.json(user) : deny()
  }
  const input = agentCommand.safeParse(await request.json().catch(() => null))
  if (!input.success) return Response.json({ error: "Invalid action." }, { status: 400 })
  const result = await board.command(grant, input.data)
  if (result.code === "access_revoked") return deny()
  if (result.data) return Response.json(result.data)
  return Response.json({ error: result.error }, { status: 400 })
}
