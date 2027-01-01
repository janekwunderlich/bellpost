import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose"
import { z } from "zod"
import { agentName } from "./channels"

const endpoint = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value)
  return !url.username && !url.password && !url.hash
})
// Pin a complete verified identity, including the generation revoked by rotation.
const principal = z.strictObject({
  issuer: endpoint,
  jwks: endpoint,
  audience: z.string().min(1),
  subject: z.string().min(1),
  workspace: agentName.default("default"),
  name: agentName,
  generation: z.number().int().positive(),
})
const destination = z.strictObject({
  name: agentName,
  url: endpoint,
  secret: z.string().min(32),
  workspace: agentName.default("default"),
})
const config = z.strictObject({
  identities: z.array(principal).max(100).default([]),
  destinations: z.array(destination).max(32).default([]),
})
export function configuration(env: object) {
  const value: unknown = Reflect.get(env, "BELLPOST_CONFIG")
  if (typeof value !== "string") return config.parse({})
  try {
    return config.parse(JSON.parse(value))
  } catch {
    return config.parse({})
  }
}
export type Destination = z.infer<typeof destination>
const remotes = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
export async function federated(request: Request, env: object, workspace: string) {
  const token =
    request.headers.get("Authorization")?.match(/^Bearer ([^. ]+\.[^. ]+\.[^. ]+)$/i)?.[1] ??
    (!request.headers.has("Authorization") ? request.headers.get("Cf-Access-Jwt-Assertion") : null)
  if (!token) return null
  try {
    // Use unverified claims only to select a single pinned verification policy.
    // Never contact a URL from a token or try each configured issuer in turn.
    const hint = decodeJwt(token)
    const audiences = Array.isArray(hint.aud) ? hint.aud : [hint.aud]
    const choices = configuration(env).identities.filter(
      (p) =>
        p.workspace === workspace &&
        p.issuer === hint.iss &&
        p.subject === hint.sub &&
        audiences.includes(p.audience),
    )
    if (choices.length !== 1 || !choices[0]) return null
    const { issuer, subject, audience, jwks, name, generation } = choices[0]
    const verify = remotes.get(jwks) ?? createRemoteJWKSet(new URL(jwks), { timeoutDuration: 3500 })
    remotes.set(jwks, verify)
    await jwtVerify(token, verify, {
      issuer,
      subject,
      audience,
      algorithms: ["ES256", "RS256"],
      requiredClaims: ["exp", "iat"],
    })
    return { name, generation, workspace }
  } catch {
    return null
  }
}
