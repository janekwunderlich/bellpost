import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { globSync } from "node:fs"
import { convertV4MiniflareOptions, Miniflare, type V4FetchHandler } from "miniflare"
import { compatibilityFlags } from "../infra"

type Options = { out?: V4FetchHandler; store?: string }

export function runtime(secret: string | undefined, options: Options = {}) {
  const bundle = ".cloudflare/output/v1/workers/default/bundle"
  return new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      cf: false,
      modulesRoot: bundle,
      modules: [bundle + "/index.js", ...globSync(bundle + "/assets/*.js")].map((path) => ({
        type: "ESModule" as const,
        path,
      })),
      compatibilityDate: "2026-12-17",
      compatibilityFlags,
      durableObjects: { ROOM: { className: "Room", useSQLite: true } },
      kvNamespaces: ["OAUTH_KV"],
      r2Buckets: ["FILES"],
      bindings: secret ? { ADMIN_SECRET: secret } : {},
      resourcePersistencePath: options.store,
      outboundService:
        options.out ??
        (() => {
          throw new Error("Unexpected external request")
        }),
    }),
  )
}

export async function start(options: Options = {}) {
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
