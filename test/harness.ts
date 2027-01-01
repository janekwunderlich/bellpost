import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { runtime, type LocalOptions } from "../sdk/local"
export { runtime }

export async function start(options: LocalOptions = {}) {
  const secret = randomBytes(32).toString("hex")
  const mf = runtime(secret, options)
  const stop = () => mf.dispose()
  try {
    const { origin } = await mf.ready
    const send = (path: string, body: unknown, cookie: string) =>
      fetch(origin + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", origin, cookie },
        body: JSON.stringify(body),
      })
    const login = await send("/api/login", { secret }, "")
    assert.equal(login.status, 200, await login.text())
    const admin = login.headers.get("Set-Cookie")?.split(";")[0]
    assert.ok(admin)
    return { origin, admin, stop, post: (path: string, body: unknown) => send(path, body, admin) }
  } catch (error) {
    await stop()
    throw error
  }
}
