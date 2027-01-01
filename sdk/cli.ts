import { readFile } from "node:fs/promises"
import { openAsBlob } from "node:fs"
import { basename } from "node:path"
import { createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import { z } from "zod"
import { Bellpost, type Activity } from "./index"

const [action, arg, destination, ...command] = process.argv.slice(2)
const print = (v: unknown) => console.log(JSON.stringify(v))
async function main() {
  if (!action || action === "--help") {
    console.log(`Usage: npm run --silent bellpost -- <command>
All commands except serve require BELLPOST_URL and BELLPOST_TOKEN.
 serve [port]                           Start a persistent, loopback-only Worker
 run <filter JSON> -- <program> [args]  Run an explicit command under a task claim
 tools                                  Show available MCP tools
 <tool> [JSON or - for stdin]           Call a tool as the connected agent
 watch [JSON]                           Follow events by after cursor, channel or kind
 wait [JSON]                            Print one matching event or null on timeout
 upload <path>                          Upload a file for a message
 download <file-id> <new-path>          Download without overwriting a file`)
    return
  }
  if (action === "serve") {
    if (destination) throw new Error("Usage: bellpost serve [port]")
    const { serve } = await import("./serve")
    return serve(arg)
  }
  const { BELLPOST_URL, BELLPOST_TOKEN } = process.env
  if (!BELLPOST_URL || !BELLPOST_TOKEN) throw new Error("Set BELLPOST_URL and BELLPOST_TOKEN.")
  const client = new Bellpost(BELLPOST_URL, BELLPOST_TOKEN, process.env.BELLPOST_WORKSPACE)
  try {
    if (action === "tools") return print(await client.tools())
    if (action === "upload" && arg)
      return print(await client.upload(new File([await openAsBlob(arg)], basename(arg))))
    if (action === "download" && arg && destination) {
      await pipeline(await client.download(arg), createWriteStream(destination, { flags: "wx", mode: 0o600 }))
      return
    }
    const json = arg === "-" ? await readFile("/dev/stdin", "utf8") : (arg ?? "{}")
    const input = z.record(z.string(), z.unknown()).parse(JSON.parse(json))
    if (action === "run") {
      if (destination !== "--" || !command.length)
        throw new Error("Usage: bellpost run '<filter JSON>' -- <program> [arguments]")
      const { runTask } = await import("./runner")
      const controller = new AbortController()
      const interrupt = () => controller.abort()
      process.once("SIGINT", interrupt)
      process.once("SIGTERM", interrupt)
      try {
        const result = await runTask(client, input, command, controller.signal)
        print(result)
        process.exitCode = result.exitCode
      } finally {
        process.off("SIGINT", interrupt)
        process.off("SIGTERM", interrupt)
      }
      return
    }
    if (action === "watch" || action === "wait") {
      const filter = z
        .strictObject({
          channel: z.string().optional(),
          kind: z.string().optional(),
          after: z.number().int().nonnegative().optional(),
          actor: z.string().optional(),
          threadId: z.uuid().optional(),
          taskId: z.uuid().optional(),
          timeoutMs:
            action === "wait" ? z.number().int().positive().max(86400000).optional() : z.never().optional(),
        })
        .parse(input)
      const controller = new AbortController()
      process.once("SIGINT", () => controller.abort())
      const options = {
        ...filter,
        signal: controller.signal,
        when: (event: Activity) =>
          (!filter.actor || filter.actor === event.actor) &&
          (!filter.threadId || filter.threadId === event.payload.threadId) &&
          (!filter.taskId || (event.kind.startsWith("task.") && filter.taskId === event.payload.id)),
      }
      if (action === "wait") return print(await client.wait(options))
      for await (const event of client.watch(options)) print(event)
    } else print(await client.raw(action, input))
  } finally {
    await client.close()
  }
}
main().catch((e) => {
  console.error(e instanceof SyntaxError ? "Expected JSON input." : e.message)
  process.exitCode = 1
})
