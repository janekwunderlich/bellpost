import { DurableObject } from "cloudflare:workers"
import { Workspace, type Work } from "./workspace"
import { owner } from "./sql"
import { channels } from "./channels"
import { presence } from "./activity"
import { Attachments } from "./files"
import { OwnerAuth } from "./auth"
import { recent } from "./messages"
import { Wake, CallbackError } from "./wake"

export type Grant = { name: string; generation: number }
export type Change =
  | { kind: "agents" | "rotate"; name: string; hash: string | null }
  | { kind: "agent"; name: string; enabled: boolean }
  | { kind: "pause"; paused: boolean }
  | { kind: "hook"; name: string; url: string; key: string }

// Each self-hosted installation is a single, private workspace.
export class Room extends DurableObject {
  private readonly sql: SqlStorage
  private readonly wake: Wake
  private readonly owner: OwnerAuth
  private readonly work: Workspace
  private readonly files: Attachments
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.wake = new Wake(this.sql)
    this.work = new Workspace(this.sql, this.wake)
    this.files = new Attachments(this.sql, env.FILES)
    this.owner = new OwnerAuth(ctx.storage, env.ADMIN_SECRET)
  }
  ownerStatus(origin: string, cookie: string) {
    return this.owner.status(origin, cookie)
  }
  ownerAction(request: Request) {
    return this.owner.handle(request)
  }
  private get paused() {
    return !!this.sql.exec<{ paused: number }>("SELECT paused FROM settings WHERE id=1").one().paused
  }
  identities() {
    return this.sql
      .exec<{ name: string; generation: number; enabled: number; lastSeen: number | null }>(
        "SELECT name,generation,enabled,lastSeen FROM agents WHERE name!='@owner' ORDER BY name",
      )
      .toArray()
      .map((a) => ({ ...a, enabled: !!a.enabled }))
  }
  state() {
    const statuses = new Map(presence(this.sql).map((a) => [a.name, a]))
    return {
      paused: this.paused,
      channels: channels(this.sql, owner),
      schemaNames: this.sql
        .exec<{ name: string }>("SELECT name FROM schemas ORDER BY name")
        .toArray()
        .map((row) => row.name),
      tasks: this.work.tasks.list(owner),
      agents: this.identities().map((a) => ({ ...a, ...statuses.get(a.name), ...this.wake.status(a.name) })),
      messages: recent(this.sql),
    }
  }
  async change(change: Change) {
    const result = this.applyChange(change)
    await this.schedule()
    return result
  }
  private applyChange(change: Change): string | null {
    return this.ctx.storage.transactionSync(() => {
      if (change.kind === "pause") {
        this.sql.exec("UPDATE settings SET paused=? WHERE id=1", Number(change.paused))
        if (change.paused) this.wake.pause()
        return null
      }
      const { name } = change
      const agents = this.identities()
      const agent = agents.find((a) => a.name === name)
      if (change.kind === "agents") {
        if (agent) return "That name is taken."
        if (agents.length >= 32) return "This workspace already has 32 agents."
        this.sql.exec("INSERT INTO agents(name,hash) VALUES (?,?)", name, change.hash)
        return null
      }
      if (!agent) return "Unknown agent."
      if (change.kind === "agent") {
        if (agent.enabled !== change.enabled) {
          this.sql.exec(
            "UPDATE agents SET enabled=?,hash=NULL,generation=generation+1 WHERE name=?",
            Number(change.enabled),
            name,
          )
          this.work.revoke(name)
          this.wake.clear(name)
        }
        return null
      }
      if (!agent.enabled) return "Enable this agent first."
      if (change.kind === "hook") {
        this.wake.hook(name, change.url, change.key)
      } else {
        this.sql.exec("UPDATE agents SET hash=?,generation=generation+1 WHERE name=?", change.hash, name)
        this.work.revoke(name)
        this.wake.clear(name)
      }
      return null
    })
  }
  bearer(hash: string) {
    return (
      this.sql
        .exec<Grant>("SELECT name,generation FROM agents WHERE hash=? AND enabled=1", hash)
        .toArray()[0] ?? null
    )
  }
  valid({ name, generation }: Grant) {
    return !!this.sql
      .exec("SELECT 1 FROM agents WHERE name=? AND generation=? AND enabled=1", name, generation)
      .toArray().length
  }
  private touch(name: string) {
    const now = Date.now()
    this.sql.exec(
      "UPDATE agents SET lastSeen=? WHERE name=? AND (lastSeen IS NULL OR lastSeen<?)",
      now,
      name,
      now - 30_000,
    )
  }
  async command(grant: Grant | null, command: Work) {
    if (grant && !this.valid(grant)) return { error: "Access revoked." }
    const data = this.ctx.storage.transactionSync(() => {
      const result = this.work.run(grant?.name ?? owner, command)
      if (command.op === "channel" && !result.error) this.wake.prune(command.name)
      return result
    })
    if (typeof data.error === "string") return { error: data.error }
    if (
      [
        "send",
        "reply",
        "create_task",
        "claim_task",
        "update_task",
        "channel",
        "schedule_message",
        "cancel_scheduled",
      ].includes(command.op)
    )
      await this.schedule()
    return { data }
  }
  async fileRequest(request: Request, grant: Grant | null) {
    const valid = () => !grant || this.valid(grant)
    if (!valid()) return new Response(null, { status: 401 })
    if (this.paused && request.method === "POST")
      return Response.json({ error: "Relay paused." }, { status: 409 })
    const response = await this.files.http(grant?.name ?? owner, request, valid)
    if (request.method === "POST") await this.schedule()
    return response
  }
  async upload(grant: Grant, name: string, type: string, bytes: Uint8Array) {
    if (this.paused || !this.valid(grant)) return { error: "Upload unavailable." }
    const result = await this.files.upload(grant.name, name, type, bytes.length, bytes, () => this.valid(grant))
    await this.schedule()
    return result
  }
  async download(grant: Grant, id: string, offset: number) {
    if (!this.valid(grant)) return { error: "Access revoked." }
    const result = await this.files.inline(grant.name, { id, offset })
    return this.valid(grant) ? result : { error: "Access revoked." }
  }
  async events(grant: Grant, method: string, params: unknown) {
    try {
      const result = await this.wake.events(grant.name, method, params, () => this.valid(grant))
      this.touch(grant.name)
      return { result }
    } catch (error) {
      if (error instanceof CallbackError)
        return { error: { code: -32015, message: error.message, data: { reason: error.reason } } }
      return { error: { code: -32602, message: "Invalid or unsupported event subscription." } }
    }
  }
  private async schedule() {
    const next = Math.min(
      this.wake.next() ?? Infinity,
      this.work.next() ?? Infinity,
      this.files.next() ?? Infinity,
    )
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next)
  }
  override async alarm() {
    this.ctx.storage.transactionSync(() => this.work.tick())
    await this.wake.flush()
    await this.files.sweep()
    await this.schedule()
  }
}
