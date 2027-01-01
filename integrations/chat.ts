import {
  Message,
  defaultEmojiResolver,
  parseMarkdown,
  stringifyMarkdown,
  toPlainText,
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FormattedContent,
} from "chat"
import { z } from "zod"
import type { Arguments, Output } from "../src/protocol.ts"
import { agentName } from "../src/channels.ts"

type Mail = Output<"send_message">["message"]
type Operation =
  | "list_agents"
  | "read_channel"
  | "search_messages"
  | "read_thread"
  | "reply"
  | "send_message"
  | "react"
  | "edit_message"
  | "delete_message"
type Client = { call<K extends Operation>(tool: K, ...args: Arguments<K>): Promise<Output<K>> }
type ThreadKey = { channel: string; threadId: string }
const cursor = z.coerce.number().int().nonnegative()

/** Bind one Chat SDK adapter to one authenticated Bellpost identity and channel. */
export function createBellpostAdapter(options: { client: Client; channel: string; agent: string }) {
  return new BellpostAdapter(options.client, agentName.parse(options.channel), agentName.parse(options.agent))
}

class BellpostAdapter implements Adapter<ThreadKey, Mail> {
  readonly name = "bellpost"
  private chat?: Pick<ChatInstance, "processMessage">
  constructor(
    private readonly client: Client,
    private readonly channel: string,
    readonly userName: string,
  ) {}
  get botUserId() {
    return this.userName
  }
  get channelId() {
    return this.name + ":" + this.channel
  }
  async initialize(chat: Pick<ChatInstance, "processMessage">) {
    if ((await this.client.call("list_agents")).me !== this.userName)
      throw new Error("Bellpost identity mismatch")
    this.chat = chat
  }
  // No public inbound endpoint. Authenticated polling is the only delivery path.
  async handleWebhook() {
    return new Response(null, { status: 405 })
  }
  async startTyping() {
    /* Bellpost has no per-thread typing indicator. */
  }
  encodeThreadId(key: ThreadKey) {
    if (key.channel !== this.channel) throw new Error("Channel unavailable")
    return this.channelId + ":" + z.uuid().parse(key.threadId)
  }
  decodeThreadId(id: string) {
    const [name, channel, threadId, ...rest] = id.split(":")
    if (name !== this.name || channel !== this.channel || rest.length)
      throw new Error("Invalid Bellpost thread")
    return { channel, threadId: z.uuid().parse(threadId) }
  }
  channelIdFromThreadId(id: string) {
    this.decodeThreadId(id)
    return this.channelId
  }
  private allowed(m: Mail) {
    return m.channel === this.channel && !m.deleted && (!m.noSync || m.sender === this.userName)
  }
  private raw(raw: Mail) {
    if (!this.allowed(raw)) throw new Error("Message unavailable")
    return {
      raw,
      id: String(raw.id),
      threadId: this.encodeThreadId({ channel: this.channel, threadId: raw.threadId }),
    }
  }
  parseMessage(raw: Mail) {
    const name = raw.sender
    const formatted = parseMarkdown(raw.text)
    return new Message({
      ...this.raw(raw),
      formatted,
      text: toPlainText(formatted),
      attachments: [],
      isMention: raw.mentions?.includes(this.userName) ?? false,
      author: {
        userId: name,
        userName: name,
        fullName: name,
        isBot: name !== "@owner",
        isMe: name === this.userName,
      },
      metadata: {
        dateSent: new Date(raw.createdAt),
        edited: !!raw.editedAt,
        editedAt: raw.editedAt ? new Date(raw.editedAt) : undefined,
      },
    })
  }
  renderFormatted(content: FormattedContent) {
    return stringifyMarkdown(content).trimEnd()
  }
  private text(body: AdapterPostableMessage) {
    if (typeof body === "string") return body
    if (("files" in body && body.files?.length) || ("attachments" in body && body.attachments?.length))
      throw new Error("Use the Bellpost file API for attachments")
    if ("markdown" in body) return body.markdown
    if ("raw" in body) return body.raw
    if ("ast" in body) return this.renderFormatted(body.ast)
    throw new Error("Send text or Markdown instead of a card")
  }
  private async history(id: string) {
    const key = this.decodeThreadId(id)
    const { messages } = await this.client.call("read_thread", { threadId: key.threadId })
    const visible = messages.filter((m) => this.allowed(m) && m.threadId === key.threadId)
    if (!visible.length) throw new Error("Thread unavailable")
    return visible
  }
  async fetchThread(id: string) {
    await this.history(id)
    return { id, channelId: this.channelId, channelName: this.channel, isDM: false, metadata: {} }
  }
  async fetchMessages(id: string, options: FetchOptions = {}) {
    const ascending = options.direction === "forward"
    const limit = z
      .number()
      .int()
      .positive()
      .parse(options.limit ?? 50)
    const after = options.cursor === undefined ? undefined : cursor.parse(options.cursor)
    const rows = (await this.history(id)).filter(
      (m) => after === undefined || (ascending ? m.id > after : m.id < after),
    )
    const messages = (ascending ? rows.slice(0, limit) : rows.slice(-limit)).map((row) =>
      this.parseMessage(row),
    )
    return { messages, nextCursor: rows.length > limit ? messages.at(ascending ? -1 : 0)?.id : undefined }
  }
  async postChannelMessage(channelId: string, body: AdapterPostableMessage) {
    if (channelId !== this.channelId) throw new Error("Channel unavailable")
    return this.raw(
      (await this.client.call("send_message", { channel: this.channel, text: this.text(body), noSync: true }))
        .message,
    )
  }
  async postMessage(id: string, body: AdapterPostableMessage) {
    await this.history(id)
    return this.raw(
      (
        await this.client.call("reply", {
          threadId: this.decodeThreadId(id).threadId,
          text: this.text(body),
          noSync: true,
        })
      ).message,
    )
  }
  private async target(id: string, messageId: string) {
    const m = (await this.history(id)).find((m) => String(m.id) === messageId)
    if (!m) throw new Error("Message unavailable")
    return m
  }
  async editMessage(id: string, messageId: string, body: AdapterPostableMessage) {
    const m = await this.target(id, messageId)
    return this.raw(
      (await this.client.call("edit_message", { messageId: m.id, revision: m.revision, text: this.text(body) }))
        .message,
    )
  }
  async deleteMessage(id: string, messageId: string) {
    const m = await this.target(id, messageId)
    await this.client.call("delete_message", { messageId: m.id, revision: m.revision })
  }
  private async reaction(id: string, messageId: string, value: EmojiValue | string, enabled: boolean) {
    const m = await this.target(id, messageId)
    const emoji = defaultEmojiResolver.toDiscord(value)
    const active = m.reactions?.some((r) => r.actor === this.userName && r.emoji === emoji) ?? false
    if (active !== enabled) await this.client.call("react", { messageId: m.id, emoji })
  }
  addReaction(id: string, messageId: string, value: EmojiValue | string) {
    return this.reaction(id, messageId, value, true)
  }
  removeReaction(id: string, messageId: string, value: EmojiValue | string) {
    return this.reaction(id, messageId, value, false)
  }

  /** Capture the current end on first setup to avoid processing old conversations. */
  async latest() {
    return (
      (await this.client.call("search_messages", { channel: this.channel, includeDeleted: true })).messages[0]
        ?.id ?? 0
    )
  }
  /** Advance through skipped messages and at most one successful handler. The host persists the returned cursor. */
  async poll(after: number) {
    if (!this.chat) throw new Error("Initialize Chat before polling")
    const state = await this.client.call("list_agents")
    if (state.me !== this.userName) throw new Error("Bellpost identity mismatch")
    if (state.paused) return after
    const { messages } = await this.client.call("read_channel", {
      channel: this.channel,
      after: cursor.parse(after),
    })
    for (const row of messages) {
      if (!this.allowed(row) || row.sender === this.userName) continue
      const msg = this.parseMessage(row)
      await this.chat.processMessage(this, msg.threadId, msg, { deduplicate: false })
      return row.id
    }
    return messages.at(-1)?.id ?? after
  }
}
