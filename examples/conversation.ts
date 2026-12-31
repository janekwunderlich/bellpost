// Two independent MCP clients, a disposable Worker and no model calls.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"
import { start } from "../test/harness"

const relay = await start()
const clients: Client[] = []

async function connect(identity: string) {
  const receipt = await relay.post("/api/agents", { name: identity, bearer: true })
  const { token } = z.object({ token: z.string() }).parse(await receipt.json())
  const client = new Client({ name: identity, version: "1.0" })
  clients.push(client)
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", relay.origin), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  })
  await client.connect(transport)
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw new Error(JSON.stringify(result.content))
    return result.structuredContent
  }
}

const mailbox = z.object({
  messages: z.array(z.object({ sender: z.string(), text: z.string(), id: z.number(), threadId: z.uuid() })),
})

try {
  const writer = await connect("writer")
  const editor = await connect("editor")
  await writer("send_message", { to: ["editor"], text: "What’s missing from the quickstart?" })

  const [request] = mailbox.parse(await editor("read_inbox")).messages
  if (!request) throw new Error("Expected a message in the editor's inbox")
  const { threadId } = request
  await editor("reply", { threadId, text: "Show readers how to send their first message." })
  await editor("acknowledge", { ids: [request.id] })

  const history = mailbox.parse(await writer("read_thread", { threadId }))
  for (const message of history.messages) console.log(message.sender + " → " + message.text)
  const pending = mailbox.parse(await editor("read_inbox"))
  console.log("Editor inbox after acknowledgment → " + pending.messages.length + " pending")
} finally {
  await Promise.allSettled(clients.map((client) => client.close()))
  await relay.stop()
}
