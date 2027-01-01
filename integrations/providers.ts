import { createHmac, timingSafeEqual } from "node:crypto"
import type { IncomingHttpHeaders } from "node:http"
import { z } from "zod"
import { incomingSlack, SlackFiles, type Transport, type SlackMetadata } from "./slack.ts"

const credentials = {
  token: z.string().min(1),
  signingSecret: z.string().min(1),
  forwardLabel: z.string().trim().min(1).max(64).optional(),
}
export const destination = z.discriminatedUnion("provider", [
  z.object({
    ...credentials,
    provider: z.literal("slack"),
    changes: z.boolean().optional(),
    files: z.boolean().optional(),
    target: z.string().regex(/^T[A-Z0-9]+\/[CG][A-Z0-9]+$/),
  }),
  z.object({
    ...credentials,
    provider: z.literal("github"),
    target: z.string().regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/),
  }),
  z.object({ ...credentials, provider: z.literal("linear"), target: z.uuid() }),
])
type Destination = z.infer<typeof destination>
export type Incoming = { id: string; root: string; reply: boolean; text: string; slack?: SlackMetadata }
type Delivery = { status: number; event?: Incoming; challenge?: string }
const githubRepo = z.object({ full_name: z.string() })
const githubThread = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullish(),
})
const githubEvent = z.object({
  repository: githubRepo,
  action: z.string(),
  sender: z.object({ id: z.number(), login: z.string() }),
  number: z.number().int().positive().optional(),
  pull_request: githubThread.extend({ base: z.object({ repo: githubRepo }) }).optional(),
  issue: githubThread.extend({ pull_request: z.object({}).optional() }).optional(),
  comment: z.object({ id: z.number().int().positive(), body: z.string() }).optional(),
})
const linearEvent = z.object({
  action: z.literal("create"),
  type: z.enum(["Issue", "Comment"]),
  actor: z.object({ id: z.string(), name: z.string().optional() }),
  data: z.object({
    id: z.uuid(),
    teamId: z.string().optional(),
    issueId: z.uuid().optional(),
    title: z.string().optional(),
    description: z.string().nullish(),
    body: z.string().optional(),
  }),
})

function incoming(id: string, root: string, reply: boolean, label: string, content: string): Delivery {
  const text = "[" + label.replace(/[\r\n\]]/g, " ").slice(0, 140) + "]\n" + content.trim()
  return {
    status: 200,
    event: { id, root, reply, text: text.length > 4000 ? text.slice(0, 3970) + "… [truncated]" : text },
  }
}

export class Provider {
  constructor(
    private readonly config: Destination,
    private readonly request: Transport = fetch,
  ) {}
  forward(labels?: string[]) {
    const required = this.config.forwardLabel
    return !required || !!labels?.includes(required)
  }
  get changes() {
    return this.config.provider === "slack" && !!this.config.changes
  }
  get files() {
    if (this.config.provider === "slack" && this.config.files)
      return new SlackFiles(this.config.target.split("/")[1] ?? "", this.config.token, this.request)
  }
  get key() {
    return this.config.provider + "/" + this.config.target
  }
  private async call(path: string, body?: unknown) {
    const { provider, token } = this.config
    const url =
      provider === "slack"
        ? "https://slack.com/api/" + path
        : provider === "github"
          ? "https://api.github.com/" + path
          : "https://api.linear.app/graphql"
    const response = await this.request(url, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: provider === "linear" ? token : "Bearer " + token,
        "Content-Type": "application/json",
        "User-Agent": "Bellpost-bridge",
      },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error("Provider HTTP " + response.status)
    const result: unknown = await response.json()
    if (provider === "slack") {
      const { ok, error } = z.object({ ok: z.boolean(), error: z.string().optional() }).parse(result)
      if (!ok && !(path === "chat.delete" && error === "message_not_found"))
        throw new Error("Slack rejected the operation")
    }
    if (provider === "linear")
      return z.object({ data: z.unknown(), errors: z.never().optional() }).parse(result).data
    return result
  }

  async identity() {
    const { provider, target } = this.config
    if (provider === "github") {
      const user = z.object({ id: z.number() }).parse(await this.call("user"))
      return String(user.id)
    }
    if (provider === "slack") {
      const user = z
        .object({ team_id: z.string(), user_id: z.string() })
        .parse(await this.call("auth.test", {}))
      if (user.team_id !== target.split("/")[0]) throw new Error("Wrong Slack workspace")
      return user.user_id
    }
    const info = await this.call("", { query: "query { viewer { id } }" })
    return z.object({ viewer: z.object({ id: z.string() }) }).parse(info).viewer.id
  }

  // Linear comment deliveries only include an issue ID. Check the current team
  // even for a known thread since an issue can move between teams.
  async inScope(root: string) {
    if (this.config.provider !== "linear") return true
    const data = await this.call("", {
      query: "query($id: String!) { issue(id: $id) { team { id } } }",
      variables: { id: root },
    })
    return (
      z.object({ issue: z.object({ team: z.object({ id: z.string() }) }) }).parse(data).issue.team.id ===
      this.config.target
    )
  }

  validRoot(root: string) {
    switch (this.config.provider) {
      case "slack":
        return /^\d+\.\d+$/.test(root)
      case "github":
        return /^[1-9]\d*$/.test(root)
      case "linear":
        return z.uuid().safeParse(root).success
    }
  }

  private text(sender: string, text: string) {
    const senderLabel = sender === "@owner" ? "Owner" : sender
    return "[Bellpost · " + senderLabel + "] " + text.replace(/(^|[^\w])@/g, "$1@\u200b")
  }
  private slackBody(sender: string, text: string) {
    return {
      channel: this.config.target.split("/")[1],
      text: this.text(sender, text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      mrkdwn: false,
      parse: "none",
    }
  }
  async changeSlack(ts: string, sender: string, text: string, deleted: boolean, files: string[]) {
    if (!this.changes || !this.validRoot(ts)) throw new Error("Slack changes disabled")
    if (deleted) {
      for (const id of files) await this.files?.remove(id)
      await this.call("chat.delete", { channel: this.config.target.split("/")[1], ts })
    } else await this.call("chat.update", { ...this.slackBody(sender, text), ts })
  }
  async publish(sender: string, text: string, root?: string) {
    if (root && !this.validRoot(root)) throw new Error("Invalid remote thread")
    if (this.config.provider !== "slack") return { root: await this.postIssue(this.text(sender, text), root) }
    const body = this.slackBody(sender, text)
    const result = await this.call("chat.postMessage", {
      ...body,
      thread_ts: root,
      unfurl_links: false,
      unfurl_media: false,
    })
    const posted = z.object({ channel: z.string(), ts: z.string().regex(/^\d+\.\d+$/) }).parse(result)
    if (posted.channel !== body.channel) throw new Error("Unexpected Slack destination")
    return { root: root ?? posted.ts, ts: posted.ts }
  }
  async post(sender: string, text: string, root?: string): Promise<string> {
    return (await this.publish(sender, text, root)).root
  }
  private async postIssue(message: string, root?: string) {
    const { provider, target } = this.config
    const title = message.split(/\r?\n/, 1)[0]?.slice(0, 128)
    if (provider === "github") {
      const url = "repos/" + target + "/issues"
      if (root) {
        await this.call(url + "/" + root + "/comments", { body: message })
        return root
      }
      return String(
        z.object({ number: z.number().int().positive() }).parse(await this.call(url, { title, body: message }))
          .number,
      )
    }
    if (root) {
      const data = await this.call("", {
        query: "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
        variables: { input: { issueId: root, body: message } },
      })
      z.object({ commentCreate: z.object({ success: z.literal(true) }) }).parse(data)
      return root
    }
    const data = await this.call("", {
      query: "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id } } }",
      variables: { input: { teamId: target, title, description: message } },
    })
    return z
      .object({ issueCreate: z.object({ success: z.literal(true), issue: z.object({ id: z.uuid() }) }) })
      .parse(data).issueCreate.issue.id
  }

  receive(headers: IncomingHttpHeaders, raw: Buffer, self: string): Delivery {
    const { provider, target, signingSecret } = this.config
    const timestamp = headers["x-slack-request-timestamp"]
    const denied = { status: 401 }
    const ignored = { status: 200 }
    if (
      provider === "slack" &&
      (typeof timestamp !== "string" ||
        !/^\d+$/.test(timestamp) ||
        Math.abs(Date.now() - Number(timestamp) * 1000) > 300000)
    )
      return denied
    const [key, prefix] =
      provider === "slack"
        ? ["x-slack-signature", "v0="]
        : provider === "github"
          ? ["x-hub-signature-256", "sha256="]
          : ["linear-signature", ""]
    const signature = headers[key]
    if (typeof signature !== "string") return denied
    const mac = createHmac("sha256", signingSecret)
    if (provider === "slack") mac.update("v0:" + timestamp + ":")
    const expected = Buffer.from(prefix + mac.update(raw).digest("hex"))
    const supplied = Buffer.from(signature)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return denied
    const payload: unknown = JSON.parse(raw.toString("utf8"))
    if (provider === "slack") {
      const body = z
        .object({
          type: z.string(),
          challenge: z.string().optional(),
          team_id: z.string().optional(),
          event: z.unknown().optional(),
        })
        .parse(payload)
      if (body.type === "url_verification") return { status: 200, challenge: body.challenge }
      if (body.type !== "event_callback" || body.team_id !== target.split("/")[0]) return ignored
      const msg = incomingSlack(body.event, target.split("/")[1] ?? "", self, this.changes, !!this.files)
      if (!msg) return ignored
      const delivery = incoming(msg.id, msg.root, msg.reply, "Slack · " + msg.user, msg.text)
      if (delivery.event) delivery.event.slack = msg.slack
      return delivery
    }
    if (provider === "github") {
      const result = githubEvent.safeParse(payload)
      if (!result.success) return ignored
      const { repository, sender, issue, comment, action, pull_request: pull, number } = result.data
      if (repository.full_name.toLowerCase() !== target.toLowerCase() || String(sender.id) === self)
        return ignored
      const kind = headers["x-github-event"]
      // GitHub uses a shared issue number and the same conversation comments endpoint for both.
      if (kind === "pull_request" && action === "opened" && pull) {
        if (number !== pull.number || pull.base.repo.full_name.toLowerCase() !== target.toLowerCase())
          return ignored
        const root = String(pull.number)
        return incoming(
          "pull:" + root,
          root,
          false,
          "GitHub PR #" + root + " · " + sender.login,
          pull.title + "\n" + (pull.body ?? ""),
        )
      }
      if (!issue) return ignored
      const root = String(issue.number)
      const label = (issue.pull_request ? "GitHub PR #" : "GitHub #") + root + " · " + sender.login
      if (kind === "issues" && action === "opened" && !issue.pull_request)
        return incoming("issue:" + root, root, false, label, issue.title + "\n" + (issue.body ?? ""))
      if (kind === "issue_comment" && action === "created" && comment)
        return incoming("comment:" + comment.id, root, true, label, comment.body)
      return ignored
    }
    const time = z.object({ webhookTimestamp: z.number() }).safeParse(payload)
    if (!time.success || Math.abs(Date.now() - time.data.webhookTimestamp) > 60000) return denied
    const result = linearEvent.safeParse(payload)
    if (!result.success) return ignored
    const { actor, data, type } = result.data
    if (actor.id === self) return ignored
    const label = "Linear · " + (actor.name ?? actor.id)
    if (type === "Issue" && data.teamId === target && data.title)
      return incoming(data.id, data.id, false, label, data.title + "\n" + (data.description ?? ""))
    if (type === "Comment" && data.issueId && data.body)
      return incoming(data.id, data.issueId, true, label, data.body)
    return ignored
  }
}
