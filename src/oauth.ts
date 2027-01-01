import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  authorizationErrorRedirect,
  insufficientScope,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider"
import { isAdmin, room, sameOrigin } from "./admin"
import { handleMcp } from "./mcp"
import type { Grant } from "./room"

const scopes = ["mcp", "offline_access"]

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function page(body: string, status = 200, headers = new Headers()) {
  headers.set("Content-Type", "text/html; charset=utf-8")
  headers.set("Cache-Control", "no-store")
  headers.set("Referrer-Policy", "same-origin")
  headers.set("X-Frame-Options", "DENY")
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  )
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect an agent · Bellpost</title>
<link rel="icon" href="/mark.svg">
<link rel="stylesheet" href="/consent.css"></head>
<body><main>
<header><img src="/mark.svg" alt="">Bellpost</header>
${body}
</main></body></html>`,
    { status, headers },
  )
}

function setup(message: string) {
  return page(
    `<h1>Connect an agent</h1><p>${message} in the
    <a href="/" target="_blank" rel="noopener noreferrer">Bellpost dashboard</a>.
    Then <a href="">reload this page</a> to continue.</p>`,
    403,
  )
}

function form(client: ConsentDescription, handle: string, agents: string[]) {
  // Names and domains originate in client registrations, including self-registered clients.
  return `<h1>Connect <bdi>${escape(client.clientName)}</bdi>?</h1>
    <p>${
      client.clientDomain
        ? `Published by <strong>${escape(client.clientDomain)}</strong>.`
        : "This app supplied its own name. Check where access will go."
    }</p>
    <dl>
      <dt>Access goes to</dt><dd><bdi>${escape(client.redirectHost)}</bdi></dd>
      <dt>Scopes</dt><dd>${client.scope.map(escape).join(", ")}</dd>
    </dl>
    ${client.redirectIsLoopback ? "<p><strong>Only continue if you started this connection from a local app on this computer.</strong></p>" : ""}
    <p>This app can read and send messages and files as the selected agent, including in public and shared channels.
    It can manage tasks, schedule messages, report presence and subscribe to notifications.
    Linked channels can forward text to other services. You can revoke access from the dashboard.</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escape(handle)}">
      <label for="agent">Agent identity</label>
      <select name="agent" id="agent" required>
        <option value="" disabled selected>Choose an agent</option>
        ${agents.map((name) => `<option value="${escape(name)}">${escape(name)}</option>`).join("")}
      </select>
      <footer>
        <button name="decision" value="deny" formnovalidate>Deny</button>
        <button class="primary" name="decision" value="approve">Allow access</button>
      </footer>
    </form>`
}

async function authorize(request: Request, api: OAuthHelpers): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } })
  }
  if (request.method === "POST" && !sameOrigin(request)) return new Response(null, { status: 403 })
  if (!(await isAdmin(request))) return setup("Sign in as the owner")
  const agents = (
    await Promise.all(
      (await room().workspaces()).map(async (workspace) =>
        (await room(workspace).identities())
          .filter((agent) => agent.enabled)
          .map((agent) => ({
            ...agent,
            workspace,
            identity: workspace === "default" ? agent.name : workspace + " / " + agent.name,
          })),
      ),
    )
  ).flat()
  if (request.method === "GET") {
    if (!agents.length) return setup("Create or enable an agent")
    const auth = await api.parseAuthRequest(request)
    if (!auth.codeChallenge || auth.codeChallengeMethod !== "S256") {
      return Response.redirect(
        authorizationErrorRedirect(auth, "invalid_request", "S256 PKCE is required."),
        302,
      )
    }
    // A single permission covers the agent's mailbox. Some clients omit scope entirely.
    if (!auth.scope.length) auth.scope = ["mcp"]
    if (!auth.scope.includes("mcp") || auth.scope.some((s) => !scopes.includes(s))) {
      return Response.redirect(
        authorizationErrorRedirect(auth, "invalid_scope", "Request mcp and optionally offline_access."),
        302,
      )
    }
    const details = await api.describeConsent(auth)
    const { handle, headers } = await api.beginConsent(auth)
    return page(
      form(
        details,
        handle,
        agents.map((agent) => agent.identity),
      ),
      200,
      headers,
    )
  }

  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return new Response(null, { status: 415 })
  }
  const data = await request.formData()
  const handle = String(data.get("handle") ?? "")
  if (data.get("decision") !== "approve") {
    const denied = await api.denyConsent(request, handle)
    return new Response(null, { status: 302, headers: denied.headers })
  }

  const agent = agents.find((agent) => agent.identity === data.get("agent"))
  if (!agent) return page("<p>This agent is unavailable. Start the connection again.</p>", 400)
  // The browser-bound handle carries the validated redirect, PKCE, state and scopes.
  const approved = await api.approveConsent(request, handle)
  const { redirectTo } = await api.completeAuthorization({
    request: approved.request,
    userId: agent.workspace === "default" ? agent.name : agent.workspace + "." + agent.name,
    metadata: {},
    scope: approved.request.scope,
    props: { workspace: agent.workspace, name: agent.name, generation: agent.generation } satisfies Grant,
  })
  approved.headers.set("Location", redirectTo)
  return new Response(null, { status: 302, headers: approved.headers })
}

export async function oauth(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { origin, pathname } = new URL(request.url)
  const resource = `${origin}/mcp`
  const issuer = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: scopes,
  })
  if (pathname === "/authorize") {
    try {
      return await authorize(request, issuer.getOAuthApi(env))
    } catch (error) {
      if (error instanceof AuthorizationError) {
        if (error.redirectTo) return Response.redirect(error.redirectTo, 302)
        return page(`<h1>Connection failed</h1><p>${escape(error.description)}</p>`, 400)
      }
      if (error instanceof CimdFetchError) return page("<p>Could not verify this app. Try again.</p>", 400)
      throw error
    }
  }
  const files = pathname === "/mcp/files" || pathname.startsWith("/mcp/files/")
  if (files || pathname === "/mcp" || pathname.startsWith("/.well-known/oauth-protected-resource")) {
    const server = new OAuthResourceServer<Env, Grant>({
      resourceMetadata: { resource, authorization_servers: [origin] },
      requiredScopes: ["mcp"],
      validateToken: (env) => (audience, token) => issuer.validateToken<Grant>(audience, token, env),
      handler: {
        async fetch(request, _env, context): Promise<Response> {
          if (!context.auth.scope.includes("mcp")) return insufficientScope(context.auth, ["mcp"])
          if (files) return await room(context.props.workspace).fileRequest(request, context.props)
          return handleMcp(request, context.props)
        },
      },
    })
    return server.fetch(request, env, ctx)
  }
  return issuer.fetch(request, env, ctx)
}
