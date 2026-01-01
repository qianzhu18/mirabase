import { verify as verifySignature, type KeyObject } from "node:crypto"

import { z } from "zod"

import type { OidcDocumentFetcher } from "./document-fetcher.js"
import {
  createJwksKeyResolver,
  type JwtSignatureAlgorithm,
  type JwtVerificationKeyResolver,
} from "./jwks-cache.js"
import type {
  IdentityTokenVerifier,
  McpDelegationAction,
  TokenVerificationResult,
  VerifiedMcpDelegation,
} from "./model.js"
import { MCP_DELEGATION_ACTIONS } from "./model.js"
import { discoverJwksUri, secureDocumentUrl } from "./oidc-discovery.js"

export type {
  OidcDocumentFetcher,
  OidcFetchRequest,
  OidcFetchResult,
} from "./document-fetcher.js"

const DEFAULT_CLOCK_SKEW_SECONDS = 30
const DEFAULT_JWKS_CACHE_TTL_MS = 600_000
const DEFAULT_FETCH_TIMEOUT_MS = 5_000
const MAX_COMPACT_JWT_LENGTH = 16_384
const MIRABASE_AGENT_KID_PREFIX = "mirabase-agent-"

/** Same width as `VerifiedExternalIdentity.subject` in `model.ts` and the column from migration 0029. */
const MAX_SUBJECT_LENGTH = 256
const MAX_DELEGATED_SPACES = 64
const MAX_DELEGATED_SPACE_ID_LENGTH = 256
const MAX_DELEGATED_SPACE_ID_CHARACTERS = 8_192
const MAX_DELEGATION_COORDINATE_LENGTH = 256

/**
 * Control characters (including DEL) have no legitimate use in a subject and can make one identity display as another
 * in logs, terminals and SQL clients. This is the only shape constraint on `sub`.
 */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u

const VerifierConfigSchema = z.object({
  issuer: z.string().url().max(2_048),
  audience: z.string().trim().min(1).max(256),
  clockSkewSeconds: z.number().int().min(0).max(300),
  jwksCacheTtlMs: z.number().int().min(1_000).max(DEFAULT_JWKS_CACHE_TTL_MS),
  fetchTimeoutMs: z.number().int().min(100).max(30_000),
}).strict()

const JwtHeaderSchema = z.object({
  alg: z.enum(["ES256", "RS256"]),
  kid: z.string().trim().min(1).max(256),
  typ: z.literal("JWT").optional(),
}).strict()

const OidcClaimsSchema = z.object({
  iss: z.string().url(),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  /**
   * The format is not restricted. Supabase issues a UUID, Auth0 `auth0|507f…`, Google a string of digits, and Keycloak
   * `f:<federation id>:<username>` for LDAP-federated users.
   *
   * The IdP defines the subject. Only two limits apply: a maximum length that matches the storage column, and no
   * control characters.
   */
  sub: z.string()
    .min(1)
    .max(MAX_SUBJECT_LENGTH)
    .refine((value) => !CONTROL_CHARACTER.test(value)),
  exp: z.number().int().positive(),
  iat: z.number().int().nonnegative(),
  nbf: z.number().int().nonnegative().optional(),
}).passthrough()

const CanonicalDelegationCoordinateSchema = z.string()
  .min(1)
  .max(MAX_DELEGATION_COORDINATE_LENGTH)
  .refine((value) => value === value.trim() && !CONTROL_CHARACTER.test(value))

const DelegatedSpaceIdSchema = z.string()
  .min(1)
  .max(MAX_DELEGATED_SPACE_ID_LENGTH)
  .refine((value) => value === value.trim() && !CONTROL_CHARACTER.test(value))

const DelegationClaimsSchema = z.object({
  evo_agent_delegation: z.literal("v1"),
  evo_agent_grant_id: z.string().uuid(),
  evo_agent_grant_version: z.number().int().positive().safe(),
  evo_agent_actions: z.array(z.enum(MCP_DELEGATION_ACTIONS))
    .min(1)
    .max(MCP_DELEGATION_ACTIONS.length)
    .refine((actions) => new Set(actions).size === actions.length),
  evo_agent_space_ids: z.array(DelegatedSpaceIdSchema)
    .min(1)
    .max(MAX_DELEGATED_SPACES)
    .refine((spaces) => new Set(spaces).size === spaces.length)
    .refine((spaces) => spaces.reduce((total, space) => total + space.length, 0)
      <= MAX_DELEGATED_SPACE_ID_CHARACTERS),
  jti: CanonicalDelegationCoordinateSchema,
  azp: CanonicalDelegationCoordinateSchema,
  client_id: CanonicalDelegationCoordinateSchema,
}).passthrough().refine((claims) => claims.azp === claims.client_id)

const MirabaseAgentClaimsSchema = z.object({
  evo_agent_issuer: z.literal("mirabase"),
  aal: z.literal("aal1"),
})

const DELEGATION_MARKER_CLAIMS = [
  "evo_agent_delegation",
  "evo_agent_grant_id",
  "evo_agent_grant_version",
  "evo_agent_actions",
  "evo_agent_space_ids",
] as const

type DelegationParseResult =
  | { readonly ok: true; readonly delegation?: VerifiedMcpDelegation }
  | { readonly ok: false }

function parseVerifiedDelegation(value: Record<string, unknown>): DelegationParseResult {
  if (!DELEGATION_MARKER_CLAIMS.some((claim) => Object.hasOwn(value, claim))) return { ok: true }
  const parsed = DelegationClaimsSchema.safeParse(value)
  if (!parsed.success) return { ok: false }
  const claims = parsed.data
  return {
    ok: true,
    delegation: Object.freeze({
      marker: claims.evo_agent_delegation,
      grant_id: claims.evo_agent_grant_id,
      grant_version: claims.evo_agent_grant_version,
      actions: Object.freeze([...claims.evo_agent_actions]) as readonly McpDelegationAction[],
      space_ids: Object.freeze([...claims.evo_agent_space_ids]),
      jti: claims.jti,
      client_id: claims.client_id,
    }),
  }
}

export type OidcJwtVerifierOptions = {
  readonly issuer: string
  readonly audience: string
  /**
   * Explicit JWKS address. When set, no discovery request is made: internal IdPs often do not expose
   * `openid-configuration`. When unset, discovery is used.
   */
  readonly jwksUri?: string
  readonly fetcher?: OidcDocumentFetcher
  readonly now?: () => number
  readonly clockSkewSeconds?: number
  readonly jwksCacheTtlMs?: number
  readonly fetchTimeoutMs?: number
}

type CompactJwt = {
  readonly header: string
  readonly payload: string
  readonly signingInput: Buffer
  readonly signature: Buffer
}

type JsonDecodeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false }

/**
 * Which part of the configuration is invalid, so the operator knows which environment variable to change. See
 * `runtime-config.ts`.
 */
export type OidcConfigurationProblem = "issuer" | "jwks_uri" | "options"

export class OidcJwtConfigurationError extends Error {
  override readonly name = "OidcJwtConfigurationError"

  readonly problem: OidcConfigurationProblem

  constructor(problem: OidcConfigurationProblem) {
    super(`invalid OIDC JWT verifier configuration: ${problem}`)
    this.problem = problem
  }
}

class OidcJwtInvariantError extends Error {
  override readonly name = "OidcJwtInvariantError"

  constructor() {
    super("unhandled OIDC JWT signature algorithm")
  }
}

function parseCompactJwt(token: string): CompactJwt | undefined {
  if (token.length === 0 || token.length > MAX_COMPACT_JWT_LENGTH) return undefined
  const segments = token.split(".")
  const header = segments[0]
  const payload = segments[1]
  const signature = segments[2]
  if (
    segments.length !== 3
    || header === undefined
    || payload === undefined
    || signature === undefined
    || !/^[A-Za-z0-9_-]+$/.test(header)
    || !/^[A-Za-z0-9_-]+$/.test(payload)
    || !/^[A-Za-z0-9_-]+$/.test(signature)
  ) return undefined

  return {
    header,
    payload,
    signingInput: Buffer.from(`${header}.${payload}`, "ascii"),
    signature: Buffer.from(signature, "base64url"),
  }
}

function decodeJson(segment: string): JsonDecodeResult {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))
    return { ok: true, value }
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false }
    throw error
  }
}

function assertNever(_value: never): never {
  throw new OidcJwtInvariantError()
}

function signatureMatches(
  algorithm: JwtSignatureAlgorithm,
  key: KeyObject,
  jwt: CompactJwt,
): boolean {
  try {
    switch (algorithm) {
      case "ES256":
        if (jwt.signature.length !== 64) return false
        return verifySignature("sha256", jwt.signingInput, {
          key,
          dsaEncoding: "ieee-p1363",
        }, jwt.signature)
      case "RS256":
        return verifySignature("RSA-SHA256", jwt.signingInput, key, jwt.signature)
      default:
        return assertNever(algorithm)
    }
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return false
    throw error
  }
}

/**
 * Creates a vendor-neutral OIDC verifier: issuer, audience, JWKS, ES256/RS256.
 *
 * The key address comes from exactly one of two sources, and is never guessed:
 * - an explicit `jwksUri`, fixed at construction;
 * - otherwise discovery, resolved once on the first verification and then pinned.
 *
 * Discovery does not run at construction because `resolveCloudRuntime` is synchronous and startup must not depend on
 * the IdP being reachable.
 *
 * Once resolved, `jwks_uri` is not resolved again: key rotation is handled by the JWKS cache (TTL and unknown kid).
 * Only an IdP moving its key endpoint requires a process restart.
 */
export function createOidcJwtVerifier(
  options: OidcJwtVerifierOptions,
): IdentityTokenVerifier {
  /**
   * The issuer is kept verbatim apart from surrounding whitespace. Do not strip the trailing slash: an Auth0 issuer
   * always ends with one (`https://tenant.auth0.com/`), as does the token's `iss`, and the comparison is exact. The
   * slash is removed only when building the discovery URL (see `discoveryUrl`).
   */
  const issuer = options.issuer.trim()
  const parsedConfig = VerifierConfigSchema.safeParse({
    issuer,
    audience: options.audience,
    clockSkewSeconds: options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS,
    jwksCacheTtlMs: options.jwksCacheTtlMs ?? DEFAULT_JWKS_CACHE_TTL_MS,
    fetchTimeoutMs: options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
  })
  if (!parsedConfig.success) throw new OidcJwtConfigurationError("options")
  // Copied into a constant because the closures below do not see the narrowing of the `safeParse` result.
  const config = parsedConfig.data
  const issuerUrl = new URL(config.issuer)
  if (
    issuerUrl.protocol !== "https:"
    || issuerUrl.username !== ""
    || issuerUrl.password !== ""
    || issuerUrl.search !== ""
    || issuerUrl.hash !== ""
  ) throw new OidcJwtConfigurationError("issuer")

  const now = options.now ?? Date.now
  const fetcherOption = options.fetcher === undefined ? {} : { fetcher: options.fetcher }
  const jwksOptions = {
    now,
    cacheTtlMs: config.jwksCacheTtlMs,
    fetchTimeoutMs: config.fetchTimeoutMs,
    ...fetcherOption,
  }

  const configuredJwksUrl = options.jwksUri === undefined
    ? undefined
    : secureDocumentUrl(options.jwksUri)
  if (options.jwksUri !== undefined && configuredJwksUrl === undefined) {
    throw new OidcJwtConfigurationError("jwks_uri")
  }

  // Memoized key resolver. Present at construction with an explicit address; with discovery it is created on the first
  // verification.
  let resolver: JwtVerificationKeyResolver | undefined = configuredJwksUrl === undefined
    ? undefined
    : createJwksKeyResolver({ jwksUrl: configuredJwksUrl, ...jwksOptions })
  let discoveryInFlight: Promise<JwtVerificationKeyResolver | undefined> | undefined

  async function discover(): Promise<JwtVerificationKeyResolver | undefined> {
    const jwksUrl = await discoverJwksUri({
      issuer,
      fetchTimeoutMs: config.fetchTimeoutMs,
      ...fetcherOption,
    })
    // Without a `jwks_uri` there is no key source and this verification fails closed. Discovery has already logged the
    // reason. Do not fall back to `${issuer}/.well-known/jwks.json`.
    if (jwksUrl === undefined) return undefined
    const created = createJwksKeyResolver({ jwksUrl, ...jwksOptions })
    resolver = created
    return created
  }

  /** Concurrent first verifications share one discovery request, as `refresh` does in the JWKS cache. */
  async function keyResolver(): Promise<JwtVerificationKeyResolver | undefined> {
    if (resolver !== undefined) return resolver
    if (discoveryInFlight !== undefined) return discoveryInFlight
    const pending = discover()
    discoveryInFlight = pending
    try {
      return await pending
    } finally {
      if (discoveryInFlight === pending) discoveryInFlight = undefined
    }
  }

  return Object.freeze({
    async verifyAccessToken(token: string): Promise<TokenVerificationResult> {
      const jwt = parseCompactJwt(token)
      if (jwt === undefined) return { ok: false }
      const decodedHeader = decodeJson(jwt.header)
      if (!decodedHeader.ok) return { ok: false }
      const header = JwtHeaderSchema.safeParse(decodedHeader.value)
      if (!header.success) return { ok: false }
      const isAgentKid = header.data.kid.startsWith(MIRABASE_AGENT_KID_PREFIX)
      // Agent keys allow only ES256. A different algorithm must not trigger key resolution or an outbound request.
      if (isAgentKid && header.data.alg !== "ES256") return { ok: false }

      // Outbound requests are allowed only after the structure checks pass: a malformed token must not make the engine
      // call the IdP.
      const keys = await keyResolver()
      if (keys === undefined) return { ok: false }

      const key = await keys.resolveKey({
        kid: header.data.kid,
        algorithm: header.data.alg,
      })
      if (key === undefined || !signatureMatches(header.data.alg, key, jwt)) return { ok: false }

      const decodedClaims = decodeJson(jwt.payload)
      if (!decodedClaims.ok) return { ok: false }
      const claims = OidcClaimsSchema.safeParse(decodedClaims.value)
      if (!claims.success || claims.data.iss !== issuer) return { ok: false }
      // This claim belongs to Mirabase agent keys only; other signing keys cannot use these identity claims.
      if (!isAgentKid && Object.hasOwn(claims.data, "evo_agent_issuer")) return { ok: false }
      const delegation = parseVerifiedDelegation(claims.data)
      if (!delegation.ok) return { ok: false }
      // An agent signing key can only carry a full delegation; without the claim it must not fall back to a native user
      // session.
      if (isAgentKid && (
        delegation.delegation === undefined || !MirabaseAgentClaimsSchema.safeParse(claims.data).success
      )) return { ok: false }
      const audiences = typeof claims.data.aud === "string" ? [claims.data.aud] : claims.data.aud
      if (!audiences.includes(config.audience)) return { ok: false }

      const nowSeconds = now() / 1_000
      const skew = config.clockSkewSeconds
      if (!Number.isFinite(nowSeconds)) return { ok: false }
      if (nowSeconds >= claims.data.exp + skew) return { ok: false }
      if (claims.data.nbf !== undefined && nowSeconds + skew < claims.data.nbf) return { ok: false }
      if (nowSeconds + skew < claims.data.iat) return { ok: false }

      return {
        ok: true,
        identity: { issuer: claims.data.iss, subject: claims.data.sub },
        ...(delegation.delegation === undefined ? {} : { delegation: delegation.delegation }),
      }
    },
  })
}
