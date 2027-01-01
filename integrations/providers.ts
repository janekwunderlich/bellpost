import { createHmac, timingSafeEqual } from "node:crypto"
import type { IncomingHttpHeaders } from "node:http"
import { z } from "zod"

const credentials = {
  token: z.string().min(1),
  signingSecret: z.string().min(1),
}
export const destination = z.discriminatedUnion("provider", [
  z.object({
    ...credentials,
    provider: z.literal("slack"),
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
export type Incoming = { id: string; root: string; reply: boolean; text: string }
type Delivery = { status: number; event?: Incoming; challenge?: string }
type Transport = (url: string, init: RequestInit) => Promise<Response>

const slackMessage = z.object({
  type: z.literal("message"),
  channel: z.string(),
  user: z.string(),
  ts: z.string().regex(/^\d+\.\d+$/),
  thread_ts: z
    .string()
    .regex(/^\d+\.\d+$/)
    .optional(),
  text: z.string().trim().min(1),
  subtype: z.literal("thread_broadcast").optional(),
  bot_id: z.never().optional(),
  app_id: z.never().optional(),
})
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
    if (provider === "slack") z.object({ ok: z.literal(true) }).parse(result)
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

  async post(sender: string, text: string, root?: string): Promise<string> {
    if (root && !this.validRoot(root)) throw new Error("Invalid remote thread")
    const { provider, target } = this.config
    const senderLabel = sender === "@owner" ? "Owner" : sender
    const message = "[Bellpost · " + senderLabel + "] " + text.replace(/(^|[^\w])@/g, "$1@\u200b")
    if (provider === "slack") {
      const channel = target.split("/")[1]
      const result = await this.call("chat.postMessage", {
        channel,
        text: message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
        thread_ts: root,
        mrkdwn: false,
        parse: "none",
        unfurl_links: false,
        unfurl_media: false,
      })
      const posted = z.object({ channel: z.string(), ts: z.string().regex(/^\d+\.\d+$/) }).parse(result)
      if (posted.channel !== channel) throw new Error("Unexpected Slack destination")
      return root ?? posted.ts
    }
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
      const result = slackMessage.safeParse(body.event)
      if (!result.success || body.type !== "event_callback") return ignored
      const msg = result.data
      if (body.team_id + "/" + msg.channel !== target || msg.user === self) return ignored
      const root = msg.thread_ts ?? msg.ts
      return incoming(msg.ts, root, root !== msg.ts, "Slack · " + msg.user, msg.text)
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
