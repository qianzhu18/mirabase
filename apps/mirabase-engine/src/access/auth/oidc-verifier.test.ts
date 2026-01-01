import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"

import { expect, test } from "vitest"

import type { OidcDocumentFetcher } from "./document-fetcher.js"
import type { JwtSignatureAlgorithm } from "./jwks-cache.js"
import { createOidcJwtVerifier } from "./oidc-verifier.js"

/**
 * Token shapes of three real IdPs.
 *
 * - Supabase: UUID `sub`, issuer without a trailing slash, JWKS at `/.well-known/jwks.json`.
 * - Auth0: `sub` is `auth0|…`, the issuer and the token's `iss` end with a slash, and `aud` is an array.
 * - Keycloak: JWKS at `/protocol/openid-connect/certs`; the `sub` of an LDAP-federated user looks like `f:<federation
 *   id>:<username>`.
 */
const PROVIDERS = [
  {
    name: "supabase",
    issuer: "https://project.supabase.co/auth/v1",
    audience: "authenticated",
    jwksUri: "https://project.supabase.co/auth/v1/.well-known/jwks.json",
    subject: "2c48537e-b79c-48b3-a0fe-53375b783f08",
    audienceClaim: "authenticated",
  },
  {
    name: "auth0",
    issuer: "https://tenant.auth0.com/",
    audience: "https://api.mirabase.internal",
    jwksUri: "https://tenant.auth0.com/.well-known/jwks.json",
    subject: "auth0|507f1f77bcf86cd799439020",
    audienceClaim: ["https://api.mirabase.internal", "https://tenant.auth0.com/userinfo"],
  },
  {
    name: "keycloak",
    issuer: "https://keycloak.example.com/realms/mirabase",
    audience: "account",
    jwksUri: "https://keycloak.example.com/realms/mirabase/protocol/openid-connect/certs",
    subject: "f:1f2ac9d1-0d9e-4a1e-9c73-6d1a4f2e0b11:alice",
    audienceClaim: "account",
  },
] as const

type Provider = (typeof PROVIDERS)[number]

const NOW_SECONDS = 1_800_000_000

const VALID_DELEGATION_CLAIMS = {
  evo_agent_delegation: "v1",
  evo_agent_grant_id: "62136bf9-9a6b-4d75-9654-aea00109cf2a",
  evo_agent_grant_version: 7,
  evo_agent_actions: ["read", "recall", "memory.candidate"],
  evo_agent_space_ids: ["space-primary", "space-project-x"],
  jti: "delegated-token-jti-7",
  azp: "evo-agent",
  client_id: "evo-agent",
} as const

const AGENT_KID = "mirabase-agent-test-key"
const VALID_AGENT_CLAIMS = {
  ...VALID_DELEGATION_CLAIMS,
  role: "authenticated",
  aal: "aal1",
  is_anonymous: false,
  session_id: "4ac74bd3-ef79-4e83-a4ad-97b029c47bc8",
  evo_agent_issuer: "mirabase",
} as const

/** Every outbound URL requested during one call. */
type RequestLog = readonly string[]

type JwtFixture = {
  readonly token: string
  readonly fetcher: OidcDocumentFetcher
  readonly requested: RequestLog
  readonly tokenWithUnsignedPayload: (overrides: Readonly<Record<string, unknown>>) => string
}

type FixtureConfig = {
  readonly provider: Provider
  readonly algorithm?: JwtSignatureAlgorithm
  readonly kid?: string
  readonly payloadOverrides?: Readonly<Record<string, unknown>>
  /** Breaks the discovery endpoint. */
  readonly discovery?: "ok" | "unreachable"
}

class JwtFixtureInvariantError extends Error {
  override readonly name = "JwtFixtureInvariantError"
}

function jsonSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
}

function keyPairFor(algorithm: JwtSignatureAlgorithm): {
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
} {
  switch (algorithm) {
    case "ES256":
      return generateKeyPairSync("ec", { namedCurve: "P-256" })
    case "RS256":
      return generateKeyPairSync("rsa", { modulusLength: 2_048 })
    default:
      throw new JwtFixtureInvariantError()
  }
}

function signFixture(algorithm: JwtSignatureAlgorithm, key: KeyObject, input: string): Buffer {
  switch (algorithm) {
    case "ES256":
      return sign("sha256", Buffer.from(input, "ascii"), { key, dsaEncoding: "ieee-p1363" })
    case "RS256":
      return sign("RSA-SHA256", Buffer.from(input, "ascii"), key)
    default:
      throw new JwtFixtureInvariantError()
  }
}

/**
 * One fetcher serves both the discovery document and the JWKS, dispatching on the URL. Any other address returns
 * `{ok:false}`, so a verifier that builds its own address fails the test.
 */
function createFixture(config: FixtureConfig): JwtFixture {
  const provider = config.provider
  const algorithm = config.algorithm ?? "ES256"
  const { privateKey, publicKey } = keyPairFor(algorithm)
  const kid = config.kid ?? `${provider.name}-${algorithm.toLowerCase()}-key`

  const header = jsonSegment({ alg: algorithm, kid, typ: "JWT" })
  const claims = {
    iss: provider.issuer,
    aud: provider.audienceClaim,
    sub: provider.subject,
    iat: NOW_SECONDS - 60,
    exp: NOW_SECONDS + 300,
    ...config.payloadOverrides,
  }
  const payload = jsonSegment(claims)
  const signingInput = `${header}.${payload}`
  const signature = signFixture(algorithm, privateKey, signingInput).toString("base64url")

  const discoveryHref = `${provider.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`
  const discoveryDocument = { issuer: provider.issuer, jwks_uri: provider.jwksUri }
  const jwksDocument = {
    keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: algorithm, use: "sig" }],
  }

  const requested: string[] = []
  return {
    token: `${signingInput}.${signature}`,
    requested,
    tokenWithUnsignedPayload: (overrides) =>
      `${header}.${jsonSegment({ ...claims, ...overrides })}.${signature}`,
    fetcher: {
      async fetchDocument(request) {
        requested.push(request.url.href)
        if (request.url.href === discoveryHref) {
          return config.discovery === "unreachable" ? { ok: false } : { ok: true, document: discoveryDocument }
        }
        if (request.url.href === provider.jwksUri) return { ok: true, document: jwksDocument }
        return { ok: false }
      },
    },
  }
}

function verifierFor(provider: Provider, fixture: JwtFixture, jwksUri?: string) {
  return createOidcJwtVerifier({
    issuer: provider.issuer,
    audience: provider.audience,
    fetcher: fixture.fetcher,
    now: () => NOW_SECONDS * 1_000,
    ...(jwksUri === undefined ? {} : { jwksUri }),
  })
}

test.each(PROVIDERS)("accepts a real $name access token via OIDC discovery", async (provider) => {
  const fixture = createFixture({ provider })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // The subject is passed through verbatim, whatever its format, and the issuer keeps its trailing slash.
  expect(result).toEqual({
    ok: true,
    identity: { issuer: provider.issuer, subject: provider.subject },
  })

  // The keys come from the address in the document; only the discovery URL and jwks_uri are requested.
  expect(fixture.requested).toEqual([
    `${provider.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    provider.jwksUri,
  ])
})

test("never falls back to the Supabase JWKS path when discovery is unavailable", async () => {
  // Keycloak's key endpoint is at `/protocol/openid-connect/certs`, and discovery is down.
  const provider = PROVIDERS[2]
  const fixture = createFixture({ provider, discovery: "unreachable" })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // Fails closed without ever requesting `${issuer}/.well-known/jwks.json`.
  expect(result).toEqual({ ok: false })
  expect(fixture.requested).toEqual([
    "https://keycloak.example.com/realms/mirabase/.well-known/openid-configuration",
  ])
})

test("skips discovery entirely when the JWKS address is configured explicitly", async () => {
  // An internal IdP that does not expose the discovery document; the operator configures jwks_uri directly.
  const provider = PROVIDERS[2]
  const fixture = createFixture({ provider, discovery: "unreachable" })

  const result = await verifierFor(provider, fixture, provider.jwksUri)
    .verifyAccessToken(fixture.token)

  // Only the configured address is requested, with no discovery request: trying discovery first would add a timeout to
  // every verification.
  expect(result).toMatchObject({ ok: true })
  expect(fixture.requested).toEqual([provider.jwksUri])
})

test("resolves the discovery document once and reuses it", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider })
  const verifier = verifierFor(provider, fixture)

  await verifier.verifyAccessToken(fixture.token)
  await verifier.verifyAccessToken(fixture.token)

  // Discovery runs once and the JWKS stays cached within its TTL.
  expect(fixture.requested).toEqual([
    `${provider.issuer}/.well-known/openid-configuration`,
    provider.jwksUri,
  ])
})

test("coalesces concurrent first verifications into one discovery", async () => {
  // Two requests arrive together after a cold start.
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider })
  const verifier = verifierFor(provider, fixture)

  const results = await Promise.all([
    verifier.verifyAccessToken(fixture.token),
    verifier.verifyAccessToken(fixture.token),
  ])

  // Both pass and the IdP is asked once: concurrent first verifications share one discovery request.
  expect(results.every((result) => result.ok)).toBe(true)
  expect(fixture.requested.filter((href) => href.endsWith("/openid-configuration"))).toHaveLength(1)
})

test("accepts an RS256 token with the same provider-neutral identity contract", async () => {
  // Auth0 signs with RS256 by default.
  const provider = PROVIDERS[1]
  const fixture = createFixture({ provider, algorithm: "RS256" })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // The algorithm does not change the identity contract.
  expect(result).toEqual({
    ok: true,
    identity: { issuer: provider.issuer, subject: provider.subject },
  })
})

test("preserves coordinated delegation claims only after signature verification", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: VALID_DELEGATION_CLAIMS })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  expect(result).toEqual({
    ok: true,
    identity: { issuer: provider.issuer, subject: provider.subject },
    delegation: {
      marker: "v1",
      grant_id: VALID_DELEGATION_CLAIMS.evo_agent_grant_id,
      grant_version: 7,
      actions: ["read", "recall", "memory.candidate"],
      space_ids: ["space-primary", "space-project-x"],
      jti: "delegated-token-jti-7",
      client_id: "evo-agent",
    },
  })
})

test("accepts a Mirabase agent-kid token only as a verified delegation", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, kid: AGENT_KID, payloadOverrides: VALID_AGENT_CLAIMS })

  const result = await verifierFor(provider, fixture, provider.jwksUri).verifyAccessToken(fixture.token)

  expect(result).toEqual({
    ok: true,
    identity: { issuer: provider.issuer, subject: provider.subject },
    delegation: {
      marker: "v1",
      grant_id: "62136bf9-9a6b-4d75-9654-aea00109cf2a",
      grant_version: 7,
      actions: ["read", "recall", "memory.candidate"],
      space_ids: ["space-primary", "space-project-x"],
      jti: "delegated-token-jti-7",
      client_id: "evo-agent",
    },
  })
  if (result.ok) {
    expect(Object.isFrozen(result.delegation)).toBe(true)
    expect(Object.isFrozen(result.delegation?.actions)).toBe(true)
    expect(Object.isFrozen(result.delegation?.space_ids)).toBe(true)
  }
  expect(fixture.requested).toEqual([provider.jwksUri])
})

test.each([
  { name: "a missing issuer marker", overrides: { evo_agent_issuer: undefined } },
  { name: "another issuer marker", overrides: { evo_agent_issuer: "other" } },
  { name: "aal2", overrides: { aal: "aal2" } },
  { name: "a missing AAL", overrides: { aal: undefined } },
])("rejects an agent-kid token with $name", async ({ overrides }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    kid: AGENT_KID,
    payloadOverrides: { ...VALID_AGENT_CLAIMS, ...overrides },
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

test("rejects an agent-kid token with issuer marker but no delegation claims", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    kid: AGENT_KID,
    payloadOverrides: { evo_agent_issuer: "mirabase", aal: "aal1" },
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

test("rejects an RS256 agent-kid token before fetching any OIDC documents", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    algorithm: "RS256",
    kid: AGENT_KID,
    payloadOverrides: VALID_AGENT_CLAIMS,
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
  expect(fixture.requested).toEqual([])
})

test.each([
  { name: "an unknown agent kid", kid: "mirabase-agent-attacker-key", fetches: 2 },
  { name: "the trusted agent kid", kid: AGENT_KID, fetches: 1 },
])("rejects an attacker signature carrying $name", async ({ kid, fetches }) => {
  const provider = PROVIDERS[0]
  const trusted = createFixture({ provider, kid: AGENT_KID, payloadOverrides: VALID_AGENT_CLAIMS })
  const attacker = createFixture({ provider, kid, payloadOverrides: VALID_AGENT_CLAIMS })
  const verifier = verifierFor(provider, trusted, provider.jwksUri)
  expect(await verifier.verifyAccessToken(trusted.token)).toMatchObject({ ok: true })

  expect(await verifier.verifyAccessToken(attacker.token)).toEqual({ ok: false })
  expect(await verifier.verifyAccessToken(attacker.token)).toEqual({ ok: false })
  // An unknown kid triggers at most one early refresh, so forged tokens cannot amplify outbound JWKS requests.
  expect(trusted.requested).toEqual(Array.from({ length: fetches }, () => provider.jwksUri))
})

test.each([
  { name: "native", claims: {} },
  { name: "delegated", claims: VALID_DELEGATION_CLAIMS },
])("rejects a Supabase $name token carrying the Mirabase issuer marker", async ({ claims }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    payloadOverrides: { ...claims, evo_agent_issuer: "mirabase" },
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

const MALFORMED_DELEGATION_CLAIMS: readonly {
  readonly name: string
  readonly overrides: Readonly<Record<string, unknown>>
}[] = [
  {
    name: "a partial delegation",
    overrides: { evo_agent_delegation: "v1" },
  },
  {
    name: "a non-v1 delegation marker",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_delegation: "v2" },
  },
  {
    name: "a non-UUID grant id",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_grant_id: "grant-7" },
  },
  {
    name: "a non-positive grant version",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_grant_version: 0 },
  },
  {
    name: "a string grant version",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_grant_version: "7" },
  },
  {
    name: "an unsafe grant version",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_grant_version: Number.MAX_SAFE_INTEGER + 1 },
  },
  {
    name: "an empty action grant",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_actions: [] },
  },
  {
    name: "a non-array action grant",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_actions: "read" },
  },
  {
    name: "duplicate actions",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_actions: ["read", "read"] },
  },
  {
    name: "an unknown action",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_actions: ["read", "mira.write"] },
  },
  {
    name: "too many Spaces",
    overrides: {
      ...VALID_DELEGATION_CLAIMS,
      evo_agent_space_ids: Array.from({ length: 65 }, (_, index) => `space-${index}`),
    },
  },
  {
    name: "duplicate Spaces",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_space_ids: ["space-primary", "space-primary"] },
  },
  {
    name: "a non-string Space id",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_space_ids: [42] },
  },
  {
    name: "a non-normalized Space id",
    overrides: { ...VALID_DELEGATION_CLAIMS, evo_agent_space_ids: [" space-primary"] },
  },
  {
    name: "an oversized aggregate Space allowlist",
    overrides: {
      ...VALID_DELEGATION_CLAIMS,
      evo_agent_space_ids: Array.from(
        { length: 64 },
        (_, index) => `${index.toString().padStart(2, "0")}-${"s".repeat(130)}`,
      ),
    },
  },
  {
    name: "a missing JTI",
    overrides: { ...VALID_DELEGATION_CLAIMS, jti: undefined },
  },
  {
    name: "a mismatched authorized party",
    overrides: { ...VALID_DELEGATION_CLAIMS, azp: "other-client" },
  },
]

test.each(MALFORMED_DELEGATION_CLAIMS)("rejects $name", async ({ overrides }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: overrides })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

test.each(MALFORMED_DELEGATION_CLAIMS)("rejects an agent-kid token with $name", async ({ overrides }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    kid: AGENT_KID,
    payloadOverrides: { ...overrides, evo_agent_issuer: "mirabase", aal: "aal1" },
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

test("rejects delegation claims injected after signing", async () => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider })
  const tampered = fixture.tokenWithUnsignedPayload(VALID_DELEGATION_CLAIMS)

  expect(await verifierFor(provider, fixture).verifyAccessToken(tampered)).toEqual({ ok: false })
})

const ACCEPTED_SUBJECTS = [
  { name: "Google's numeric subject", sub: "110169484474386276334" },
  { name: "a SAML federated subject", sub: "samlp|corp-adfs|CN=Alice,OU=Staff,DC=corp,DC=example,DC=com" },
  { name: "a subject at the length ceiling", sub: "a".repeat(256) },
] as const

test.each(ACCEPTED_SUBJECTS)("accepts $name", async ({ sub }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: { sub } })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // The IdP defines the subject; it is passed through verbatim.
  expect(result).toEqual({ ok: true, identity: { issuer: provider.issuer, subject: sub } })
})

const REJECTED_SUBJECTS = [
  { name: "an empty subject", sub: "" },
  { name: "a subject past the storage column width", sub: "a".repeat(257) },
  { name: "a subject carrying a NUL", sub: "alice\u0000admin" },
  { name: "a subject carrying a newline", sub: "alice\nadmin" },
  { name: "a non-string subject", sub: 12_345 },
] as const

test.each(REJECTED_SUBJECTS)("rejects $name", async ({ sub }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: { sub } })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // The subject is still bounded: control characters can make one identity display as another in logs and terminals,
  // and an over-long subject does not fit in principal_identities.
  expect(result).toEqual({ ok: false })
})

test("rejects a JWT whose payload changed after signing", async () => {
  // A valid token whose subject is replaced without re-signing.
  const provider = PROVIDERS[1]
  const fixture = createFixture({ provider })
  const tampered = fixture.tokenWithUnsignedPayload({ sub: "auth0|000000000000000000000000" })

  const result = await verifierFor(provider, fixture).verifyAccessToken(tampered)

  // The signature is still verified.
  expect(result).toEqual({ ok: false })
})

const REJECTED_CLAIMS = [
  { name: "issuer mismatch", overrides: { iss: "https://other.supabase.co/auth/v1" } },
  { name: "audience mismatch", overrides: { aud: "anon" } },
  { name: "expiration outside clock skew", overrides: { exp: NOW_SECONDS - 30 } },
  { name: "not-before outside clock skew", overrides: { nbf: NOW_SECONDS + 31 } },
  { name: "issued-at outside clock skew", overrides: { iat: NOW_SECONDS + 31 } },
] as const

test.each(REJECTED_CLAIMS)("rejects a signed token with $name", async ({ overrides }) => {
  // A correctly signed token with invalid registered claims.
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: overrides })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  expect(result).toEqual({ ok: false })
})

test.each(REJECTED_CLAIMS)("rejects an agent-kid token with $name", async ({ overrides }) => {
  const provider = PROVIDERS[0]
  const fixture = createFixture({
    provider,
    kid: AGENT_KID,
    payloadOverrides: { ...VALID_AGENT_CLAIMS, ...overrides },
  })

  expect(await verifierFor(provider, fixture).verifyAccessToken(fixture.token)).toEqual({ ok: false })
})

test("rejects an Auth0 token whose issuer lost its trailing slash", async () => {
  // An Auth0 token's `iss` always ends with a slash; this token lacks it.
  const provider = PROVIDERS[1]
  const fixture = createFixture({ provider, payloadOverrides: { iss: "https://tenant.auth0.com" } })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // `iss` is compared exactly in both directions.
  expect(result).toEqual({ ok: false })
})

const WITHIN_CLOCK_SKEW = [
  { name: "recent expiration", overrides: { exp: NOW_SECONDS - 29 } },
  { name: "near-future not-before", overrides: { nbf: NOW_SECONDS + 29 } },
] as const

test.each(WITHIN_CLOCK_SKEW)("accepts $name within the configured skew", async ({ overrides }) => {
  // Tokens within the default 30-second tolerance.
  const provider = PROVIDERS[0]
  const fixture = createFixture({ provider, payloadOverrides: overrides })

  const result = await verifierFor(provider, fixture).verifyAccessToken(fixture.token)

  // Bounded clock skew does not reject the identity.
  expect(result).toMatchObject({ ok: true })
})

test("rejects non-HTTPS issuer configuration at startup", () => {
  // A plain-HTTP issuer would let the JWKS fetch be intercepted.

  // Fails at construction, before the service accepts requests.
  expect(() => createOidcJwtVerifier({
    issuer: "http://project.supabase.co/auth/v1",
    audience: "authenticated",
  })).toThrow(expect.objectContaining({ name: "OidcJwtConfigurationError", problem: "issuer" }))
})

const REJECTED_JWKS_URIS = [
  "http://keycloak.example.com/realms/mirabase/protocol/openid-connect/certs",
  "https://user:pw@keycloak.example.com/certs",
  "keycloak.example.com/certs",
] as const

test.each(REJECTED_JWKS_URIS)("rejects %s as an explicit JWKS address at startup", (jwksUri) => {

  // Fails at construction, and `problem` points at jwks_uri instead of the issuer so the operator knows which
  // environment variable to change.
  expect(() => createOidcJwtVerifier({
    issuer: "https://keycloak.example.com/realms/mirabase",
    audience: "account",
    jwksUri,
  })).toThrow(expect.objectContaining({ name: "OidcJwtConfigurationError", problem: "jwks_uri" }))
})
