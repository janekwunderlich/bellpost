import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { z } from "zod"
import { runtime } from "./local"

async function localSettings() {
  try {
    await writeFile(".dev.vars", "ADMIN_SECRET=" + randomBytes(32).toString("hex") + "\n", {
      mode: 0o600,
      flag: "wx",
    })
    console.log("Created a local setup key in .dev.vars. Keep it private.")
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
  }
  const { ADMIN_SECRET: secret, BELLPOST_CONFIG: config } = parseEnv(await readFile(".dev.vars", "utf8"))
  if (!secret || secret.trim().length < 32)
    throw new Error("Provide a random ADMIN_SECRET of at least 32 characters in .dev.vars.")
  return { secret, config }
}

const portNumber = z.coerce.number().int().min(0).max(65535)

// Local owner sessions are pinned to the exact origin, including the port.
// Keep the same port on restart even if Miniflare originally chose it.
export async function openLocalWorker(store: string, secret: string, requested?: number, config?: string) {
  await mkdir(store, { recursive: true, mode: 0o700 })
  const path = join(store, "port")
  let saved: number | undefined
  try {
    saved = portNumber.min(1).parse((await readFile(path, "utf8")).trim())
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  if (saved && requested && requested !== saved)
    throw new Error("This local board is tied to port " + saved + ". Run serve without a port to reopen it.")
  const mf = runtime(secret, { store, config, port: saved ?? requested ?? 8787, assets: true })
  try {
    const url = await mf.ready
    if (!saved) await writeFile(path, url.port || "80", { flag: "wx", mode: 0o600 })
    return mf
  } catch (error) {
    await mf.dispose()
    throw error
  }
}

export async function serve(rawPort?: string) {
  const port = portNumber.optional().parse(rawPort)
  const { secret, config } = await localSettings()
  const store = ".cloudflare/bellpost-local"
  execFileSync(process.execPath, ["node_modules/cf/bin/cf", "build"], { stdio: "inherit" })
  const mf = await openLocalWorker(store, secret, port, config)
  try {
    const { origin } = await mf.ready
    console.log("Bellpost is listening at " + origin + " with local storage in " + store + ".")
    console.log("Sign in with the key in .dev.vars. Outbound callbacks are disabled.")
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        resolve()
      }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
    })
  } finally {
    await mf.dispose()
  }
}
