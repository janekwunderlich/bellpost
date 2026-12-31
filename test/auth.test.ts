import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test, type TestContext } from "node:test"
import { runtime } from "./harness"

const local = "http://127.0.0.1:8787"
const hosted = "https://bellpost.test"

function workspace(t: TestContext, origin: string) {
  const secret = randomBytes(32).toString("hex")
  const mf = runtime(secret)
  t.after(() => mf.dispose())
  const state = (cookie = "") => mf.dispatchFetch(origin + "/api/state", { headers: { cookie } })
  const post = (path: string, body: unknown, cookie = "", source: string | null = origin) =>
    mf.dispatchFetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie, ...(source && { origin: source }) },
      body: JSON.stringify(body),
    })
  return { secret, state, post }
}

test("local sign-in requires the dashboard origin and logout revokes the session", async (t) => {
  const { secret, state, post } = workspace(t, local)
  const initial = await state()
  assert.equal(initial.status, 401)
  assert.partialDeepStrictEqual(await initial.json(), { mode: "local" })
  for (const source of [null, hosted]) {
    assert.equal((await post("/api/login", { secret }, "", source)).status, 403)
  }

  const login = await post("/api/login", { secret })
  assert.equal(login.status, 200)
  const header = login.headers.get("set-cookie")
  assert.ok(header && /;\s*HttpOnly/i.test(header) && /;\s*SameSite=Lax/i.test(header))
  const cookie = header.split(";")[0]
  assert.ok(cookie)
  assert.equal((await state(cookie)).status, 200)
  assert.equal((await post("/api/logout", {}, cookie, hosted)).status, 403)
  assert.equal((await state(cookie)).status, 200)
  assert.equal((await post("/api/logout", {}, cookie)).status, 200)
  assert.equal((await state(cookie)).status, 401)
})

test("owner secret submissions are limited on both login and enrollment", async (t) => {
  for (const [origin, path] of [
    [local, "/api/login"],
    [hosted, "/api/enroll"],
  ] as const) {
    const { post, secret } = workspace(t, origin)
    const invalid = { secret: randomBytes(32).toString("hex") }
    for (let i = 0; i < 5; i++) assert.equal((await post(path, invalid)).status, 401)
    const limited = await post(path, { secret })
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get("retry-after")) > 0)
  }
})

test("hosted setup requires a verified, discoverable passkey before granting access", async (t) => {
  const { secret, state, post } = workspace(t, hosted)
  const initial = await state()
  assert.equal(initial.status, 401)
  assert.partialDeepStrictEqual(await initial.json(), { mode: "enroll" })
  const login = await post("/api/login", { secret })
  const passkey = await post("/api/passkey", {})
  assert.ok(login.status >= 400 && login.status < 500)
  assert.ok(passkey.status >= 400 && passkey.status < 500)

  const options = await post("/api/enroll", { secret })
  assert.equal(options.status, 200)
  assert.partialDeepStrictEqual(await options.json(), {
    rp: { id: "bellpost.test" },
    authenticatorSelection: { userVerification: "required", residentKey: "required" },
  })
  const header = options.headers.get("set-cookie")
  assert.ok(header && /;\s*HttpOnly/i.test(header) && /;\s*Secure/i.test(header))
  const challenge = header.split(";")[0]
  assert.ok(challenge)
  assert.equal((await state(challenge)).status, 401)
  assert.equal((await post("/api/enroll/finish", {}, challenge)).status, 400)
  assert.equal((await state(challenge)).status, 401)
})
