import { createPublicKey, type KeyObject } from "node:crypto"

import { z } from "zod"

import {
  DEFAULT_OIDC_DOCUMENT_FETCHER,
  type OidcDocumentFetcher,
} from "./document-fetcher.js"

const MAX_JWKS_KEYS = 32
const UNKNOWN_KID_REFRESH_INTERVAL_MS = 60_000

const CommonJwkSchema = z.object({
  kid: z.string().trim().min(1).max(256),
  use: z.string().optional(),
  key_ops: z.array(z.string()).max(16).optional(),
})

// `alg` is optional (RFC 7517 §4.4). When omitted it is inferred from the key type; the algorithm allowlist for JWT
// headers is unchanged.
const EcJwkSchema = CommonJwkSchema.extend({
  kty: z.literal("EC"),
  alg: z.literal("ES256").optional(),
  crv: z.literal("P-256"),
  x: z.string().min(1),
  y: z.string().min(1),
})

const RsaJwkSchema = CommonJwkSchema.extend({
  kty: z.literal("RSA"),
  alg: z.literal("RS256").optional(),
  n: z.string().min(1),
  e: z.string().min(1),
})

const VerificationJwkSchema = z.discriminatedUnion("kty", [EcJwkSchema, RsaJwkSchema])

// Only the outer shape of the document is validated; keys are filtered one by one. An IdP often publishes encryption
// keys or other curves and algorithms in the same JWKS, and one unusable key must not reject every token of the issuer.
const JwksDocumentSchema = z.object({
  keys: z.array(z.unknown()).max(MAX_JWKS_KEYS),
})

export type JwtSignatureAlgorithm = "ES256" | "RS256"

export type JwtKeyReference = {
  readonly kid: string
  readonly algorithm: JwtSignatureAlgorithm
}

export interface JwtVerificationKeyResolver {
  resolveKey(reference: JwtKeyReference): Promise<KeyObject | undefined>
}

type JwksKeyResolverOptions = {
  readonly jwksUrl: URL
  readonly fetcher?: OidcDocumentFetcher
  readonly now: () => number
  readonly cacheTtlMs: number
  readonly fetchTimeoutMs: number
}

type CachedVerificationKey = JwtKeyReference & {
  readonly key: KeyObject
}

type CachedKeySet = {
  readonly keys: readonly CachedVerificationKey[]
  readonly expiresAt: number
}

function verificationKeys(document: unknown): readonly CachedVerificationKey[] | undefined {
  const parsed = JwksDocumentSchema.safeParse(document)
  if (!parsed.success) return undefined

  // Local builder for an immutable cache snapshot.
  const keys: CachedVerificationKey[] = []
  for (const candidate of parsed.data.keys) {
    const parsedKey = VerificationJwkSchema.safeParse(candidate)
    if (!parsedKey.success) continue
    const jwk = parsedKey.data
    if (jwk.use !== undefined && jwk.use !== "sig") continue
    if (jwk.key_ops !== undefined && !jwk.key_ops.includes("verify")) continue
    try {
      const key = jwk.kty === "EC"
        ? createPublicKey({
            key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
            format: "jwk",
          })
        : createPublicKey({
            key: { kty: jwk.kty, n: jwk.n, e: jwk.e },
            format: "jwk",
          })
      const expectedKeyType = jwk.kty === "EC" ? "ec" : "rsa"
      if (key.type !== "public" || key.asymmetricKeyType !== expectedKeyType) continue
      keys.push({ kid: jwk.kid, algorithm: jwk.kty === "EC" ? "ES256" : "RS256", key })
    } catch (error) {
      // A bad key is skipped; the remaining signing keys still apply.
      if (error instanceof Error) continue
      throw error
    }
  }
  return Object.freeze(keys)
}

function matchingKey(
  keys: readonly CachedVerificationKey[],
  reference: JwtKeyReference,
): KeyObject | undefined {
  const matches = keys.filter((candidate) => (
    candidate.kid === reference.kid && candidate.algorithm === reference.algorithm
  ))
  return matches.length === 1 ? matches[0]?.key : undefined
}

export function createJwksKeyResolver(options: JwksKeyResolverOptions): JwtVerificationKeyResolver {
  const fetcher = options.fetcher ?? DEFAULT_OIDC_DOCUMENT_FETCHER
  let cached: CachedKeySet | undefined
  let refreshInFlight: Promise<CachedKeySet | undefined> | undefined
  let nextUnknownKidRefreshAt = 0

  async function load(): Promise<CachedKeySet | undefined> {
    const result = await fetcher.fetchDocument({
      url: options.jwksUrl,
      signal: AbortSignal.timeout(options.fetchTimeoutMs),
    })
    if (!result.ok) return undefined
    const keys = verificationKeys(result.document)
    if (keys === undefined) return undefined
    return Object.freeze({ keys, expiresAt: options.now() + options.cacheTtlMs })
  }

  async function refresh(): Promise<CachedKeySet | undefined> {
    if (refreshInFlight !== undefined) return refreshInFlight
    const pending = load()
    refreshInFlight = pending
    try {
      const loaded = await pending
      if (loaded !== undefined) cached = loaded
      return loaded
    } finally {
      if (refreshInFlight === pending) refreshInFlight = undefined
    }
  }

  return Object.freeze({
    async resolveKey(reference: JwtKeyReference): Promise<KeyObject | undefined> {
      const now = options.now()
      let active = cached
      if (active === undefined || active.expiresAt <= now) active = await refresh()
      if (active === undefined) return undefined

      const found = matchingKey(active.keys, reference)
      if (found !== undefined) return found

      if (now < nextUnknownKidRefreshAt) return undefined
      nextUnknownKidRefreshAt = now + UNKNOWN_KID_REFRESH_INTERVAL_MS
      const rotated = await refresh()
      return rotated === undefined ? undefined : matchingKey(rotated.keys, reference)
    },
  })
}
