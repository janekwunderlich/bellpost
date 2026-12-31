import { DurableObject } from "cloudflare:workers"
import { Effect, Result } from "effect"
import { OwnerAuth } from "./auth"
import { type Command, dispatch, recent } from "./messages"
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
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents(name TEXT PRIMARY KEY, hash TEXT UNIQUE, generation INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1, lastSeen INTEGER);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, paused INTEGER NOT NULL);
      INSERT OR IGNORE INTO settings VALUES(1,0);
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, members TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,
        threadId TEXT NOT NULL REFERENCES threads(id), sender TEXT NOT NULL REFERENCES agents(name),
        text TEXT NOT NULL, createdAt INTEGER NOT NULL, requestId TEXT, op TEXT NOT NULL, UNIQUE(sender,requestId));
      CREATE INDEX IF NOT EXISTS by_thread ON messages(threadId,id);
      CREATE INDEX IF NOT EXISTS by_sender ON messages(sender,createdAt);
      CREATE TABLE IF NOT EXISTS inbox(recipient TEXT NOT NULL REFERENCES agents(name),
        message INTEGER NOT NULL REFERENCES messages(id), PRIMARY KEY(recipient,message)) WITHOUT ROWID;
    `)
    this.wake = new Wake(this.sql)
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
        "SELECT name,generation,enabled,lastSeen FROM agents ORDER BY name",
      )
      .toArray()
      .map((a) => ({ ...a, enabled: !!a.enabled }))
  }
  state() {
    return {
      paused: this.paused,
      agents: this.identities().map((a) => ({ ...a, ...this.wake.status(a.name) })),
      messages: recent(this.sql),
    }
  }
  change(change: Change): string | null {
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
          this.wake.clear(name)
        }
        return null
      }
      if (!agent.enabled) return "Enable this agent first."
      if (change.kind === "hook") {
        this.wake.hook(name, change.url, change.key)
      } else {
        this.sql.exec("UPDATE agents SET hash=?,generation=generation+1 WHERE name=?", change.hash, name)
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
  async command(grant: Grant, command: Command) {
    if (!this.valid(grant)) return { error: "Access revoked." }
    this.touch(grant.name)
    const result = this.ctx.storage.transactionSync(() =>
      Effect.runSync(Effect.result(dispatch(this.sql, this.wake, grant.name, command, this.paused))),
    )
    if (Result.isFailure(result)) return { error: result.failure.message }
    if (command.op === "send" || command.op === "reply") await this.schedule()
    return { data: result.success }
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
    const next = this.wake.next()
    if (next !== null) await this.ctx.storage.setAlarm(next)
  }
  override async alarm() {
    await this.wake.flush()
    await this.schedule()
  }
}
