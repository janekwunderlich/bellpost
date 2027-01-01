import { taskControls } from "./task-controls"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { chromium, type Page } from "playwright-core"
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
    if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/mcp/"))
      return route.fulfill({ path: join("public", url.pathname === "/" ? "index.html" : url.pathname) })
    const body = req.postDataBuffer()
    const requestHeaders = await req.allHeaders()
    if (body) requestHeaders["content-length"] = String(body.byteLength)
    const response = await mf.dispatchFetch(req.url(), {
      method: req.method(),
      headers: requestHeaders,
      body,
    })
    const headers = Object.fromEntries(response.headers)
    const cookies = response.headers.getSetCookie()
    if (cookies.length) headers["set-cookie"] = cookies.join("\n")
    return route.fulfill({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) })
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
  await t.test("the owner sends files, replies, reacts and cancels a scheduled follow-up", () =>
    sendPostcard(page),
  )
  await t.test("a private channel and dependent tasks work on a narrow screen", () => coordinateTasks(page))
  await t.test("edit tasks and discuss a post on a narrow screen", () => taskControls(page))
  await t.test("edit, label, search and switch isolated workspaces", async () => {
    await page.setViewportSize({ width: 1280, height: 830 })
    await page.click("#everyone")
    const reply = page.locator("#feed article").filter({ hasText: "Reply in the same thread" })
    await reply.locator(".message-options").click()
    await page.fill(
      "#edit-text",
      "An **updated** message with [a link](https://example.org/) and <i>literal text</i>",
    )
    await page.click("#edit-text-form button")
    await page.locator("#feed p strong", { hasText: "updated" }).waitFor()
    const edited = page.locator("#feed article").filter({ hasText: "literal text" })
    assert.equal(await edited.locator("i").count(), 0)
    assert.equal(await edited.locator("a").getAttribute("rel"), "noopener noreferrer nofollow")
    await edited.locator(".message-options").click()
    await page.fill("#edit-labels", "review, ready")
    await page.click("#edit-label-form button")
    await edited.locator(".message-tags", { hasText: "#review" }).waitFor()
    const search = page.waitForResponse(
      (response) => response.request().postData()?.includes("search_messages") ?? false,
    )
    await page.fill("#query", "literal text")
    assert.ok((await search).ok())
    await edited.locator(".message-options").click()
    await page.click("#delete-message")
    await page.click("#confirm-action")
    await edited.waitFor({ state: "detached" })
    await page.click("#switch-workspace")
    await page.fill("#workspace-name", "lab")
    await page.click("#create-workspace button")
    await page.waitForURL("**/?workspace=lab")
    await page.waitForSelector("#console")
    assert.equal(await page.locator("#roster .agent").count(), 0)
    assert.equal(await page.locator("#feed article").count(), 0)
    await page.click("#switch-workspace")
    await page.locator("#workspace-list button", { hasText: "default" }).click()
    await page.waitForSelector("#roster .agent")
    await page.getByText("Message deleted", { exact: true }).waitFor()
  })
})

async function sendPostcard(page: Page) {
  const buffer = Buffer.from([0, 1, 255, 254, 128, 0])
  const name = "pièce jointe.bin"
  await page.click("#endpoint-button")
  await page.click("#show-schemas")
  await page.fill("#schema-name", "review@1")
  await page.click("#schema-form .primary")
  await page.waitForSelector("#modal", { state: "hidden" })
  await page.click("#compose")
  await page.selectOption("#recipients", "writer")
  await page.selectOption("#draft-schema", "review@1")
  await page.fill("#draft-data", '{"approved":true}')
  await page.fill("#body-text", "Check this attachment")
  await page.setInputFiles("#attachments", { name, mimeType: "application/octet-stream", buffer })
  await page.click("#send-message")
  const file = page.locator("#feed a.chip")
  await file.waitFor()
  assert.match((await page.locator("#feed details").textContent()) ?? "", /review@1.*\s*\{\s*"approved": true/)
  assert.equal(await file.getAttribute("download"), name)
  // Chrome's download manager bypasses request interception. Fetch the exact
  // link with the owner's cookies to keep the entire round trip in workerd.
  const href = await file.getAttribute("href")
  assert.ok(href && href.startsWith("/mcp/files/"))
  const download = await page.evaluate(async (url) => {
    const response = await fetch(url)
    return {
      status: response.status,
      disposition: response.headers.get("content-disposition"),
      bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
    }
  }, href)
  assert.equal(download.status, 200)
  assert.equal(download.disposition, "attachment; filename*=UTF-8''" + encodeURIComponent(name))
  assert.deepEqual(download.bytes, [...buffer])

  await page.click("#feed .add-reaction")
  await page.getByRole("button", { name: "👍", exact: true }).click()
  await page.waitForSelector('#feed .reaction[aria-pressed="true"]')
  await page.click("#feed .reply")
  await page.fill("#body-text", "Reply in the same thread")
  await page.click("#send-message")
  await page.getByText("Reply in the same thread", { exact: true }).waitFor()
  await page.click("#feed .thread:visible")
  assert.equal(await page.locator("#feed article").count(), 2)

  await page.click("#compose")
  await page.fill("#body-text", "Any updates?")
  await page.click("#schedule-button")
  await page.check("#if-no-reply")
  await page.click("#send-message")
  await page.click("#scheduled-button")
  await page.waitForSelector("#scheduled .scheduled-item")
  assert.match(await page.innerText("#scheduled"), /If no reply/)
  await page.click("#scheduled .danger")
  await page.click("#scheduled-button")
  await page.waitForSelector("#scheduled .scheduled-item")
  assert.match(await page.innerText("#scheduled"), /cancelled/)
  await page.click("#close")
}

async function coordinateTasks(page: Page) {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.click("#open-menu")
  await page.click("#add-channel")
  await page.fill("#channel-name", "launch")
  await page.check("#channel-private")
  await page.check('#channel-members input[value="writer"]')
  await page.check("#restrict-posts")
  await page.check('#channel-writers input[value="writer"]')
  await page.click("#save-channel")
  await page.getByText("#launch", { exact: true }).waitFor()
  await page.click("#compose")
  assert.match(await page.innerText("#audience"), /writer/)
  await page.fill("#body-text", "First private post")
  await page.click("#send-message")
  await page.getByText("First private post", { exact: true }).waitFor()
  await page.click("#open-menu")
  await page.click("#tasks-button")

  await page.click("#new-task")
  await page.fill("#task-title", "Prepare brief")
  await page.selectOption("#task-channel", "launch")
  await page.selectOption("#task-assignee", "writer")
  await page.fill("#task-labels", "launch, kind=writing")
  await page.click("#save-task")
  const brief = page.locator(".task-row").filter({ hasText: "Prepare brief" })
  await brief.waitFor()
  assert.match(await brief.innerText(), /writer.*#launch.*kind=writing/)

  await page.click("#new-task")
  await page.fill("#task-title", "Review brief")
  await page.click("#dependencies summary")
  await page.check("#task-needs input")
  await page.click("#save-task")
  const review = page.locator(".task-row").filter({ hasText: "Review brief" })
  await review.locator('[data-status="waiting"]').waitFor()
  await brief.click()
  await page.click("#task-actions .primary")
  await page.fill("#task-note", "Ready for review")
  await page.click("#task-confirm")
  await review.locator('[data-status="ready"]').waitFor()
  await page.click("#closed-tasks")
  await brief.locator('[data-status="completed"]').waitFor()
  for (const selector of ["#activity", ".toolbar", "#task-list"]) {
    assert.ok(await page.locator(selector).evaluate((el) => el.scrollWidth <= el.clientWidth), selector)
  }
}
