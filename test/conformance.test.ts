import assert from "node:assert/strict"
import { test } from "node:test"
import { z } from "zod"
import { start } from "./harness"
import { Bellpost } from "../sdk/index"
import { sqlite } from "../sdk/storage"
import { conformance } from "./conformance"

test("shared workspace contract • SQLite", async (t) => {
  const board = sqlite()
  t.after(board.close)
  await conformance(t, board)
})

test("shared workspace contract • Cloudflare Worker via MCP", async (t) => {
  const { post, origin, stop } = await start()
  t.after(stop)
  const clients = new Map<string, Bellpost>()
  await conformance(t, {
    async admin(op, args = {}) {
      const adding = op === "add_agent"
      const response = await (adding
        ? post("/api/agents", { ...args, bearer: true })
        : post("/api/work", { ...args, op }))
      assert.ok(response.ok, "Worker setup failed for " + op)
      const body = z.record(z.string(), z.unknown()).parse(await response.json())
      if (adding) {
        const client = new Bellpost(origin, z.string().parse(body.token))
        clients.set(z.string().parse(args.name), client)
        t.after(() => client.close())
      }
      return body
    },
    agent(name) {
      const client = clients.get(name)
      assert.ok(client)
      return client
    },
  })
})
