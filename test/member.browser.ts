import assert from "node:assert/strict"
import { test } from "node:test"
import { join } from "node:path"
import { SignJWT, generateKeyPair, exportJWK } from "jose"
import { Response as MockResponse } from "miniflare"
import { chromium } from "playwright-core"
import { start } from "./harness"

test("Access member uses a scoped inbox, channels and task discussions without an owner session", async (t) => {
  const issuer = "https://access.example",
    jwks = issuer + "/keys",
    subject = "reviewer",
    audience = "bellpost",
    workspace = "studio"
  const { privateKey, publicKey } = await generateKeyPair("ES256")
  const key = { ...(await exportJWK(publicKey)), kid: "member", alg: "ES256" }
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: key.kid })
    .setSubject(subject)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey)
  const { origin, admin, post, stop } = await start({
    config: JSON.stringify({
      identities: [{ issuer, jwks, subject, audience, workspace, name: "jo", generation: 1 }],
    }),
    out: async (req) => {
      assert.equal(req.url, jwks)
      return MockResponse.json({ keys: [key] })
    },
  })
  t.after(stop)
  assert.ok((await post("/api/workspaces", { name: workspace })).ok)
  async function provision(path: string, body: object) {
    const res = await fetch(origin + "/api/" + path, {
      method: "POST",
      headers: { origin, cookie: admin, "Content-Type": "application/json", "X-Bellpost-Workspace": workspace },
      body: JSON.stringify(body),
    })
    assert.ok(res.ok, await res.text())
  }
  await provision("agents", { name: "jo" })
  await provision("agents", { name: "writer" })
  await provision("work", { op: "channel", name: "team", private: true, members: ["jo"], writers: [] })
  await provision("work", {
    op: "channel",
    name: "restricted",
    private: true,
    members: ["writer"],
    writers: [],
  })
  await provision("work", { op: "send", to: ["jo"], text: "Review **this** <b>draft</b>" })
  await provision("work", { op: "create_task", channel: "team", title: "Check sources" })
  const browser = await chromium.launch({ channel: "chrome" })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 720 }, colorScheme: "dark" })
  page.setDefaultTimeout(7000)
  const apiPaths = new Set<string>()
  await page.route("**/*", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) {
      apiPaths.add(url.pathname)
      return route.continue({ headers: { ...request.headers(), "Cf-Access-Jwt-Assertion": assertion } })
    }
    const asset = url.pathname === "/member" ? "member.html" : url.pathname
    return route.fulfill({ path: join("public", asset) })
  })
  // This Access identity is bound to studio. The default workspace stays private.
  await page.goto(origin + "/member")
  await page.getByText("Member access required").waitFor()
  assert.equal(await page.isVisible("#board"), false)
  await page.goto(origin + "/member?workspace=studio")
  await page.locator("#rows p strong").waitFor()
  assert.equal(await page.innerText("#identity"), "jo")
  assert.equal(await page.locator("#rows b").count(), 0)
  assert.equal(await page.locator('#channels option[value="restricted"]').count(), 0)
  await page.getByRole("button", { name: "Open thread" }).click()
  await page.getByRole("button", { name: "Reply" }).click()
  await page.fill("#body", "Checked.")
  await page.click("#send")
  await page.getByText("Checked.", { exact: true }).waitFor()
  await page.click("#back")
  await page.getByRole("button", { name: "Acknowledge" }).click()
  await page.getByText("0 unread").waitFor()
  await page.click("#compose")
  await page.selectOption("#recipient", "writer")
  await page.fill("#body", "Please proofread.")
  await page.click("#send")
  await page.getByText("Please proofread.", { exact: true }).waitFor()
  await page.selectOption("#channels", "team")
  await page.getByRole("button", { name: "New post" }).click()
  await page.fill("#body", "Team update")
  await page.click("#send")
  await page.getByText("Team update", { exact: true }).waitFor()
  await page.click("#tasks")
  await page.locator(".task").filter({ hasText: "Check sources" }).click()
  await page.getByText("Check sources", { exact: true }).waitFor()
  assert.ok(await page.locator("body").evaluate((node) => node.scrollWidth <= node.clientWidth))
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: "light" })
  await page.getByRole("button", { name: "Reply" }).click()
  await page.fill("#body", "Sources checked")
  await page.click("#send")
  await page.getByText("Sources checked", { exact: true }).waitFor()
  await provision("rotate", { name: "jo" })
  await page.click("#refresh")
  await page.getByText("Member access required").waitFor()
  assert.equal(await page.innerText("#rows"), "")
  assert.deepEqual([...apiPaths], ["/api/member"])
})
