import { globSync } from "node:fs"
import { convertV4MiniflareOptions, Miniflare, type V4FetchHandler } from "miniflare"
import { compatibilityFlags } from "../infra"

export type LocalOptions = {
  out?: V4FetchHandler
  store?: string
  config?: string
  port?: number
  assets?: boolean
}

export function runtime(secret: string | undefined, options: LocalOptions = {}) {
  const output = ".cloudflare/output/v1/workers/default"
  const bundle = output + "/bundle"
  return new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: options.port,
      assets: options.assets
        ? { directory: output + "/assets", routerConfig: { has_user_worker: true } }
        : undefined,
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
      bindings: {
        ...(secret ? { ADMIN_SECRET: secret } : {}),
        ...(options.config ? { BELLPOST_CONFIG: options.config } : {}),
      },
      resourcePersistencePath: options.store,
      outboundService:
        options.out ??
        (() => {
          throw new Error("Unexpected external request")
        }),
    }),
  )
}
