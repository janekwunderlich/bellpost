import { bindings, defineConfig, exports } from "cf/config"
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" }
import { compatibilityDate, compatibilityFlags } from "./infra.ts"

export default defineConfig(({ mode }) => ({
  worker: {
    name: "bellpost",
    entrypoint,
    compatibilityDate,
    compatibilityFlags,
    observability: { enabled: true, traces: { enabled: true } },
    env: {
      OAUTH_KV: bindings.kv(),
      FILES: bindings.r2(),
      // The deploy button has no secret prompt. Start locked, then set the
      // secret in the dashboard. A required binding blocks the first upload.
      ADMIN_SECRET: mode === "development" ? bindings.secret() : undefined,
    },
    exports: { Room: exports.durableObject({ storage: "sqlite" }) },
  },
}))
