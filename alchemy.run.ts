import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect } from "effect"
import { compatibilityDate, compatibilityFlags } from "./infra.ts"

const local = process.env.ALCHEMY_DEV === "true"
export default Alchemy.Stack(
  "Bellpost",
  {
    providers: Cloudflare.providers(),
    state: local ? Alchemy.localState() : Cloudflare.state(),
  },
  Effect.gen(function* () {
    const secret = yield* Config.Redacted("ADMIN_SECRET")
    const kv = yield* Cloudflare.KV.Namespace("OAuth")
    const files = yield* Cloudflare.R2.Bucket("Files")
    const worker = yield* Cloudflare.Worker("Bellpost", {
      main: "./src/index.ts",
      // The pinned Alchemy beta ships a November workerd binary.
      compatibility: { date: local ? "2026-11-24" : compatibilityDate, flags: compatibilityFlags },
      observability: { enabled: true, traces: { enabled: true } },
      assets: "./public",
      env: {
        ADMIN_SECRET: secret,
        OAUTH_KV: kv,
        FILES: files,
        ROOM: Cloudflare.DurableObject("Room"),
      },
    })
    return { url: worker.url }
  }),
)
