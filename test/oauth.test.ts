import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { test } from "node:test"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"
import { start } from "./harness"

for (const workspace of ["default", "studio"])
  test("PKCE, refresh and scoped revocation in " + workspace, async (t) => {
    const { origin, stop, admin, post } = await start()
    t.after(stop)
    assert.deepEqual(await (await post("/api/agents", { name: "dot" })).json(), { ok: true })
    const scoped = (path: string) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          origin,
          cookie: admin,
          "Content-Type": "application/json",
          "X-Bellpost-Workspace": workspace,
        },
        body: JSON.stringify({ name: "dot" }),
      })
    if (workspace !== "default") {
      assert.ok((await post("/api/workspaces", { name: workspace })).ok)
      assert.ok((await scoped("/api/agents")).ok)
    }
    const selected = workspace === "default" ? "dot" : workspace + " / dot"
    const resource = `${origin}/mcp`
    const challenge = await fetch(resource)
    assert.equal(challenge.status, 401)
    assert.ok(
      challenge.headers.get("www-authenticate")?.includes(`${origin}/.well-known/oauth-protected-resource/mcp`),
    )
    const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`)
    assert.equal(metadata.status, 200)
    assert.partialDeepStrictEqual(await metadata.json(), {
      issuer: origin,
      registration_endpoint: `${origin}/register`,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
    })

    const redirect_uri = "http://127.0.0.1:8123/callback"
    const registration = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Bellpost <test>",
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: "none",
      }),
    })
    assert.equal(registration.status, 201)
    const { client_id } = z.object({ client_id: z.string() }).parse(await registration.json())
    const code_verifier = randomBytes(32).toString("base64url")
    const params = new URLSearchParams({
      client_id,
      redirect_uri,
      resource,
      response_type: "code",
      state: "round-trip",
      scope: "mcp offline_access",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
    })
    const authorize = `${origin}/authorize?${params}`
    assert.equal((await fetch(authorize)).status, 403)
    const consent = await fetch(authorize, { headers: { cookie: admin }, redirect: "manual" })
    assert.equal(consent.status, 200)
    const markup = await consent.text()
    assert.ok(markup.includes("Bellpost &#60;test&#62;"))
    assert.ok(markup.includes(selected))
    const handle = markup.match(/name="handle" value="([^"]+)"/)?.[1]
    const binding = consent.headers.get("set-cookie")?.split(";")[0]
    assert.ok(handle && binding)
    const approve = (cookie: string) =>
      fetch(`${origin}/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie, origin },
        body: new URLSearchParams({ handle, decision: "approve", agent: selected }),
      })
    assert.equal((await approve(admin)).status, 400)
    const decision = await approve(`${admin}; ${binding}`)
    assert.equal(decision.status, 302)
    const callback = new URL(decision.headers.get("location") ?? "")
    assert.equal(callback.origin + callback.pathname, redirect_uri)
    assert.equal(callback.searchParams.get("state"), "round-trip")
    const code = callback.searchParams.get("code")
    assert.ok(code)

    const exchange = async (fields: Record<string, string>) => {
      const response = await fetch(`${origin}/token`, {
        method: "POST",
        body: new URLSearchParams({ client_id, resource, ...fields }),
      })
      assert.equal(response.status, 200)
      return z.object({ access_token: z.string(), refresh_token: z.string() }).parse(await response.json())
    }
    const initial = await exchange({ grant_type: "authorization_code", code, redirect_uri, code_verifier })
    const refreshed = await exchange({ grant_type: "refresh_token", refresh_token: initial.refresh_token })
    const headers = { Authorization: `Bearer ${refreshed.access_token}` }
    const upload = await fetch(origin + "/mcp/files", {
      method: "POST",
      headers: { ...headers, "X-Filename": "notes.txt" },
      body: "notes",
    })
    assert.equal(upload.status, 201)
    const { file } = z.object({ file: z.object({ id: z.string() }) }).parse(await upload.json())
    const download = () => fetch(origin + "/mcp/files/" + file.id, { headers })
    assert.equal(await (await download()).text(), "notes")
    const client = new Client({ name: "bellpost-test", version: "1.0" })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers } }))
      assert.ok((await client.listTools()).tools.some((tool) => tool.name === "read_inbox"))
    } finally {
      await client.close()
    }
    if (workspace !== "default") {
      assert.ok((await post("/api/rotate", { name: "dot" })).ok)
      assert.equal(await (await download()).text(), "notes")
    }
    assert.ok((await scoped("/api/rotate")).ok)
    assert.equal((await download()).status, 401)
    const revoked = await fetch(resource, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    assert.equal(revoked.status, 401)
  })
