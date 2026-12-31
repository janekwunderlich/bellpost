import { drizzleAdapter } from "@better-auth/drizzle-adapter"
import { passkey } from "@better-auth/passkey"
import { createAuthEndpoint } from "better-auth/api"
import { setSessionCookie } from "better-auth/cookies"
import { betterAuth } from "better-auth/minimal"
import { lt } from "drizzle-orm"
import { drizzle } from "drizzle-orm/durable-sqlite"
import { z } from "zod"
import { hash, hex } from "./tokens"
import { migrateAuth, schema } from "./auth-schema"

type Owner = { id: string; origin: string; setupHash: string; signingKey: string }
type Mode = "enroll" | "local" | "passkey" | "origin"
const local = (origin: string) => /^http:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)
const fail = (error: string, status: number) => Response.json({ error }, { status })
const setup = z.strictObject({ secret: z.string() })
const credential = z.object({
  id: z.string(),
  rawId: z.string(),
  type: z.literal("public-key"),
  clientExtensionResults: z.object({}),
})
const registration = z.strictObject({
  response: credential.extend({
    response: z.object({
      clientDataJSON: z.string(),
      attestationObject: z.string(),
      transports: z.array(z.string()).optional(),
    }),
  }),
})
const assertion = z.strictObject({
  response: credential.extend({
    response: z.object({
      clientDataJSON: z.string(),
      authenticatorData: z.string(),
      signature: z.string(),
      userHandle: z.string().optional(),
    }),
  }),
})

function createAuth(db: ReturnType<typeof drizzle>, owner: Owner) {
  const { origin, id } = owner
  return betterAuth({
    appName: "Bellpost",
    baseURL: origin,
    secret: owner.signingKey,
    // Durable Object SQLite supports synchronous transactions only.
    database: drizzleAdapter(db, { provider: "sqlite", schema, transaction: false }),
    session: { expiresIn: 8 * 3600, disableSessionRefresh: true, cookieCache: { enabled: false } },
    logger: { level: "error", log: () => console.error({ event: "owner_auth_failed" }) },
    advanced: {
      cookiePrefix: "bellpost",
      useSecureCookies: origin.startsWith("https:"),
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax", path: "/" },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    plugins: [
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Bellpost",
        origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          requireSession: false,
          resolveUser: () => ({ id, name: "Bellpost owner" }),
        },
      }),
      {
        id: "local-development",
        endpoints: {
          localLogin: createAuthEndpoint("/local", { method: "POST" }, async (ctx) => {
            if (!local(origin)) throw ctx.error("FORBIDDEN")
            const user = await ctx.context.internalAdapter.findUserById(id)
            if (!user) throw ctx.error("UNAUTHORIZED")
            const session = await ctx.context.internalAdapter.createSession(id)
            await setSessionCookie(ctx, { user, session })
            return ctx.json({ ok: true })
          }),
        },
      },
    ],
  })
}

// The singleton Room owns setup, passkeys and sessions. No Better Auth router
// is mounted publicly. Only the server-side operations below are reachable.
export class OwnerAuth {
  private readonly db
  private readonly configured
  private cached?: { id: string; auth: ReturnType<typeof createAuth> }

  constructor(
    private readonly storage: DurableObjectStorage,
    secret: string | undefined,
  ) {
    migrateAuth(storage.sql)
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS auth_attempts (
        bucket TEXT PRIMARY KEY, until INTEGER NOT NULL, attempts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_attempt_expiry ON auth_attempts(until);
    `)
    this.db = drizzle(storage)
    this.configured = hash(secret ?? "")
  }

  private auth(owner: Owner) {
    if (this.cached?.id !== owner.id) this.cached = { id: owner.id, auth: createAuth(this.db, owner) }
    return this.cached.auth.api
  }

  private current(origin: string, configured: Uint8Array) {
    const owner = this.storage.kv.get<Owner>("owner")
    const active = owner?.setupHash === hex(configured) ? owner : undefined
    let mode: Mode
    if (active && active.origin !== origin) mode = "origin"
    else if (local(origin)) mode = "local"
    else if (active && this.db.select({ id: schema.passkey.id }).from(schema.passkey).get()) mode = "passkey"
    else mode = "enroll"
    return { owner: active, mode }
  }

  async status(origin: string, cookie: string) {
    const { owner, mode } = this.current(origin, await this.configured)
    if (!cookie || !owner || mode === "origin" || mode === "enroll") return { mode, signedIn: false }
    const session = await this.auth(owner).getSession({ headers: new Headers({ cookie }) })
    return { mode, signedIn: session?.user.id === owner.id }
  }

  private initialize(origin: string, setupHash: string) {
    const owner: Owner = {
      id: crypto.randomUUID(),
      origin,
      setupHash,
      signingKey: hex(crypto.getRandomValues(new Uint8Array(32))),
    }
    this.storage.transactionSync(() => {
      // Rotation replaces only the owner. Foreign keys cascade to sessions and passkeys.
      this.db.delete(schema.user).run()
      this.db.delete(schema.verification).run()
      const now = new Date()
      this.db
        .insert(schema.user)
        .values({
          id: owner.id,
          name: "Bellpost owner",
          email: "owner@bellpost.invalid",
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      this.storage.kv.put("owner", owner)
    })
    return owner
  }

  // auth.api calls skip Better Auth's HTTP middleware. Count attempts in
  // SQLite so limits survive Worker and Durable Object restarts.
  private allow(ip: string, bootstrap: boolean) {
    const sql = this.storage.sql
    const now = Date.now()
    sql.exec("DELETE FROM auth_attempts WHERE until <= ?", now)
    const { attempts } = sql
      .exec<{ attempts: number }>(
        `INSERT INTO auth_attempts VALUES(?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 RETURNING attempts`,
        (bootstrap ? "setup:" : "passkey:") + ip,
        now + 60_000,
      )
      .one()
    return attempts <= (bootstrap ? 5 : 30)
  }

  async handle(request: Request) {
    const { origin, pathname } = new URL(request.url)
    const bootstrap = pathname === "/api/login" || pathname === "/api/enroll"
    const ip = request.headers.get("cf-connecting-ip") ?? "local"
    if (pathname !== "/api/logout" && !this.allow(ip, bootstrap))
      return Response.json(
        { error: "Too many attempts. Try again in a minute." },
        { status: 429, headers: { "Retry-After": "60" } },
      )
    const data: unknown = await request.json().catch(() => null)
    const headers = new Headers({ origin, cookie: request.headers.get("cookie") ?? "" })
    if (request.headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", ip)
    const params = { headers, asResponse: true } as const
    const configured = await this.configured
    const parsed = bootstrap && setup.safeParse(data)
    const supplied = parsed && parsed.success ? await hash(parsed.data.secret) : undefined
    // Read the enrollment state after the last await, immediately before any initialization.
    const { owner, mode } = this.current(origin, configured)
    const invalid = () =>
      Response.json({ error: "Reload Bellpost to continue signing in.", mode }, { status: 409 })
    if (mode === "origin") return invalid()
    let result: Response
    if (bootstrap) {
      if (mode !== (pathname === "/api/login" ? "local" : "enroll")) return invalid()
      if (!supplied || !crypto.subtle.timingSafeEqual(configured, supplied))
        return fail("Incorrect setup secret.", 401)
      const api = this.auth(owner ?? this.initialize(origin, hex(configured)))
      if (mode === "enroll") return api.generatePasskeyRegistrationOptions(params)
      result = await api.localLogin(params)
    } else {
      if (!owner) return invalid()
      const api = this.auth(owner)
      if (pathname === "/api/logout") result = await api.signOut(params)
      else if (pathname === "/api/passkey" && mode === "passkey")
        return api.generatePasskeyAuthenticationOptions(params)
      else if (pathname === "/api/enroll/finish" && mode === "enroll") {
        const input = registration.safeParse(data)
        if (!input.success) return fail("Invalid passkey.", 400)
        result = await api.verifyPasskeyRegistration({
          ...params,
          body: { ...input.data, createSession: true },
        })
      } else if (pathname === "/api/passkey/finish" && mode === "passkey") {
        const input = assertion.safeParse(data)
        if (!input.success) return fail("Invalid passkey.", 400)
        result = await api.verifyPasskeyAuthentication({ ...params, body: input.data })
      } else return invalid()
    }
    if (!result.ok) return fail("Unable to verify your passkey. Please try again.", 401)
    this.db.delete(schema.session).where(lt(schema.session.expiresAt, new Date())).run()
    // Never forward a session token or account data in a JSON response.
    const cookies = new Headers()
    for (const cookie of result.headers.getAll("Set-Cookie")) cookies.append("Set-Cookie", cookie)
    return Response.json({ ok: true }, { headers: cookies })
  }
}
