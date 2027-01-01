import { sha256 } from "@noble/hashes/sha2.js"
import { hex } from "./tokens"
import { Watchers, watcher } from "./watchers"
import { configuration } from "./identity"
import type { z } from "zod"
import { DurableObject, exports as worker } from "cloudflare:workers"
import { descriptions } from "./tools"
import { Workspace, type Work } from "./workspace"
import { owner } from "./sql"
import { channels, contacts } from "./channels"
import { presence } from "./activity"
import { Attachments } from "./files"
import { OwnerAuth } from "./auth"
import { subscriptions } from "./inbox"
import { recent } from "./messages"
import { Wake, CallbackError } from "./wake"

export type Grant = { name: string; generation: number; workspace?: string }
export type Change =
  | z.infer<typeof watcher>
  | { kind: "remove-watcher"; name: string }
  | { kind: "resume-watcher"; name: string }
  | { kind: "agents" | "rotate"; name: string; hash: string | null }
  | { kind: "agent"; name: string; enabled: boolean }
  | { kind: "pause"; paused: boolean }
  | { kind: "hook"; name: string; url: string; key: string }

export const roomName = (name = "default") => (name === "default" ? "workspace" : "workspace:" + name)
// Keep the original object and passkey as the installation root. Every extra
// workspace uses a distinct Durable Object, its own SQLite database and alarm.
export class Room extends DurableObject {
  private readonly sql: SqlStorage
  private readonly wake: Wake
  private readonly owner: OwnerAuth
  private readonly work: Workspace
  private readonly files: Attachments
  private readonly watchers: Watchers
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.wake = new Wake(this.sql)
    this.work = new Workspace(this.sql, this.wake)
    this.sql.exec("CREATE TABLE IF NOT EXISTS workspaces(name TEXT PRIMARY KEY)")
    this.watchers = new Watchers(
      this.sql,
      configuration(env).destinations.filter((d) =>
        ctx.id.equals(worker.Room.idFromName(roomName(d.workspace))),
      ),
    )
    this.files = new Attachments(this.sql, env.FILES)
    this.owner = new OwnerAuth(ctx.storage, env.ADMIN_SECRET)
  }
  workspaces() {
    return [
      "default",
      ...this.sql
        .exec<{ name: string }>("SELECT name FROM workspaces ORDER BY name")
        .toArray()
        .map((row) => row.name),
    ]
  }
  createWorkspace(name: string) {
    if (this.workspaces().length >= 16) return false
    return (
      name !== "default" &&
      !!this.sql.exec("INSERT OR IGNORE INTO workspaces(name) VALUES(?)", name).rowsWritten
    )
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
  participant(grant: Grant) {
    if (!this.valid(grant)) return null
    return {
      me: grant.name,
      agents: contacts(this.sql),
      channels: channels(this.sql, grant.name),
      paused: this.paused,
    }
  }
  state() {
    const statuses = new Map(presence(this.sql).map((a) => [a.name, a]))
    return {
      paused: this.paused,
      ...this.watchers.state(),
      channels: channels(this.sql, owner),
      schemaNames: this.sql
        .exec<{ name: string }>("SELECT name FROM schemas ORDER BY name")
        .toArray()
        .map((row) => row.name),
      tasks: this.work.tasks.list(owner),
      agents: this.identities().map((a) => ({ ...a, ...statuses.get(a.name), ...this.wake.status(a.name) })),
      follows: subscriptions(this.sql, owner),
      unreadIds: this.sql
        .exec<{ message: number }>(
          "SELECT message FROM inbox WHERE recipient=? ORDER BY message DESC LIMIT 500",
          owner,
        )
        .toArray()
        .map((r) => r.message),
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
      if (change.kind === "watcher" || change.kind === "remove-watcher" || change.kind === "resume-watcher")
        return this.watchers.change(change)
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
        this.work.tasks.syncPublicThreads()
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
          this.work.tasks.syncPublicThreads()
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
    if (grant && !this.valid(grant)) return { error: "Access revoked.", code: "access_revoked" }
    const data = this.ctx.storage.transactionSync(() => {
      const result = this.work.run(grant?.name ?? owner, command)
      if (command.op === "channel" && !result.error) this.wake.prune(command.name)
      return result
    })
    if (typeof data.error === "string")
      return { error: data.error, code: typeof data.code === "string" ? data.code : "rejected" }
    if (command.op === "channel" || command.op === "register_schema" || !descriptions[command.op][2])
      await this.schedule()
    return { data }
  }
  async fileRequest(request: Request, grant: Grant | null): Promise<Response> {
    const valid = () => (!grant || this.valid(grant)) && (request.method !== "POST" || !this.paused)
    if (grant && !this.valid(grant)) return new Response(null, { status: 401 })
    if (this.paused && request.method === "POST")
      return Response.json({ error: "Relay paused." }, { status: 409 })
    const response = await this.files.http(grant?.name ?? owner, request, valid)
    if (request.method === "POST") await this.schedule()
    return response
  }
  async upload(grant: Grant, name: string, type: string, bytes: Uint8Array, requestId?: string) {
    if (this.paused || !this.valid(grant)) return { error: "Upload unavailable." }
    const result = await this.files.upload(
      grant.name,
      name,
      type,
      bytes.length,
      bytes,
      () => this.valid(grant) && !this.paused,
      requestId,
      requestId ? hex(sha256(bytes)) : undefined,
    )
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
      this.paused ? Infinity : (this.watchers.next() ?? Infinity),
      this.work.next() ?? Infinity,
      this.files.next() ?? Infinity,
    )
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1))
  }
  override async alarm() {
    this.ctx.storage.transactionSync(() => this.work.tick())
    if (!this.paused) await this.watchers.flush()
    await this.wake.flush()
    await this.files.sweep()
    await this.schedule()
  }
}
