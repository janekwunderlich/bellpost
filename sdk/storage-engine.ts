import { z } from "zod"
import { agentName, channelInput } from "../src/channels"
import { registerSchema } from "../src/structured"
import { operations } from "../src/tools"
import { agentCommand, Workspace } from "../src/workspace"
import { owner, type Sql } from "../src/sql"

export type Fields = Record<string, unknown>
export type Request = { actor: string; tool: string; args: Fields }
export type Backend = { run: (command: Request) => Promise<Fields>; close: () => Promise<void> }

// One command engine, including validation and access decisions, for both
// embedded stores. A trusted process chooses identities. Never expose this
// function as a network endpoint.
export function engine(sql: Sql) {
  const work = new Workspace(sql, {
    enqueue() {
      /* Embedded clients poll their inbox. */
    },
  })
  return ({ actor, tool, args }: Request): Fields => {
    work.tick()
    if (actor === owner) {
      if (tool === "add_agent") {
        const { name } = z.strictObject({ name: agentName }).parse(args)
        if (sql.exec("SELECT name FROM agents WHERE enabled=1").toArray().length >= 32)
          return { error: "Agent limit reached." }
        if (!sql.exec("INSERT INTO agents(name) VALUES(?) ON CONFLICT(name) DO NOTHING", name).rowsWritten)
          return { error: "Name already taken." }
        work.tasks.syncPublicThreads()
        return { ok: true }
      }
      if (tool === "channel") return work.run(actor, channelInput.parse({ ...args, op: tool }))
      if (tool === "register_schema") return work.run(actor, registerSchema.parse({ ...args, op: tool }))
      if (tool === "tick") return { ok: true }
    }
    const operation = operations.find((row) => row.name === tool)
    if (!operation) throw new Error("Unknown embedded tool.")
    return work.run(actor, agentCommand.parse({ ...args, op: operation.op }))
  }
}
