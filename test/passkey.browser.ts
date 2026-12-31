import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { runtime } from "./harness"

test("an owner enrolls once, returns with a passkey and recovers without losing the workspace", async (t) => {
  const origin = "https://bellpost.test"
  const store = await mkdtemp(join(tmpdir(), "bellpost-passkey-"))
  const secret = randomBytes(32).toString("hex")
  let mf = runtime(secret, { store })
  t.after(async () => {
    await mf.dispose()
    await rm(store, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ channel: "chrome" })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("WebAuthn.enable")
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })

  // Give Chrome an HTTPS origin without a certificate or public server. All
  // API calls go to the compiled Worker, including WebAuthn verification.
  await page.route("**/*", async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith("/api/"))
      return route.fulfill({ path: join("public", url.pathname === "/" ? "index.html" : url.pathname) })
    const response = await mf.dispatchFetch(req.url(), {
      method: req.method(),
      headers: await req.allHeaders(),
      body: req.postData(),
    })
    const headers = Object.fromEntries(response.headers)
    const cookies = response.headers.getSetCookie()
    if (cookies.length) headers["set-cookie"] = cookies.join("\n")
    return route.fulfill({ status: response.status, headers, body: await response.text() })
  })

  const enroll = async (key: string) => {
    await page.waitForSelector('[data-mode="enroll"]')
    await page.fill("#secret", key)
    await page.click("#login-submit")
    await page.waitForSelector("#console")
  }
  await page.goto(origin)
  await enroll(secret)
  const [session] = (await page.context().cookies()).filter((cookie) => cookie.name.endsWith("session_token"))
  assert.ok(session?.secure && session.httpOnly && session.sameSite === "Lax")
  const duplicate = await mf.dispatchFetch(origin + "/api/enroll", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ secret }),
  })
  assert.equal(duplicate.status, 409)
  const alias = await mf.dispatchFetch("https://alias.test/api/state")
  assert.partialDeepStrictEqual(await alias.json(), { mode: "origin" })

  await page.click("[data-add]")
  await page.fill("#name", "writer")
  await page.click("#create .primary")
  await page.waitForSelector("#pair")
  assert.equal(await page.isVisible("#token"), false)
  await page.click("#done")
  await page.click("#roster .manage")
  await page.click("#rotate")
  await page.check("#rotate-bearer")
  await page.click("#confirm-action")
  await page.waitForSelector("#token")
  assert.ok((await page.inputValue("#token")).startsWith("bp_"))
  await page.click("#done")
  await page.click("#logout")
  await page.waitForSelector('[data-mode="passkey"]')
  assert.equal(await page.isVisible("#secret"), false)
  await page.click("#login-submit")
  await page.waitForSelector("#console")

  await mf.dispose()
  mf = runtime(secret, { store })
  await page.reload()
  await page.waitForSelector("#console")
  const replacement = randomBytes(32).toString("hex")
  await mf.dispose()
  mf = runtime(replacement, { store })
  await page.reload()
  await enroll(replacement)
  await page.waitForSelector("#roster .agent")
  assert.match(await page.innerText("#roster"), /writer/)
})
