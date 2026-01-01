import { expect, test } from "vitest"

import type { QueryResult, Queryable } from "@mirabase/database"

import { agentMemoryRef, agentMemoryVisibilitySql } from "../../entries/agent-memory-policy.js"
import { authWriteIdentity } from "../../authority/write-authority.js"
import { assertDelegatedSpaces, assertNotApiKey, assertNotDelegated, assertNotSpaceBoundKey } from "../../cloud-api/delegation-bounds.js"
import { authSpaceBound, ownerSpaceAccessMode, spaceAccessMode, spaceAccessPredicate } from "../space-access.js"
import { scopedIdempotencyKey } from "../tenant-scope.js"
import {
  API_KEY_ISSUER,
  API_KEY_TOKEN_PREFIX,
  createApiKeyVerifier,
  createCompositeTokenVerifier,
  generateApiKeyToken,
  hashApiKeyToken,
} from "./api-key.js"
import { resolveAuthContext } from "./context.js"
import {
  PrincipalIdSchema,
  TenantIdSchema,
  type AuthContext,
  type AuthServices,
  type DirectoryPrincipal,
  type IdentityTokenVerifier,
  type TokenVerificationResult,
  type VerifiedMcpDelegation,
} from "./model.js"

const IDENTITY = { issuer: "https://auth.example.test", subject: "alice" }
const PRINCIPAL = {
  principal_id: PrincipalIdSchema.parse("principal-alice"),
  tenant_id: TenantIdSchema.parse("tenant-acme"),
  roles: ["member"],
  entitlements: ["plan:pro"],
  capabilities: ["knowledge:read", "knowledge:write"],
} satisfies DirectoryPrincipal

const DELEGATION = {
  marker: "v1", grant_id: "grant-1", grant_version: 3, actions: ["read", "write"],
  space_ids: ["space-a"], jti: "jti-1", client_id: "client-1",
} satisfies VerifiedMcpDelegation

function services(result: TokenVerificationResult, principal: DirectoryPrincipal = PRINCIPAL): AuthServices {
  return {
    verifier: { verifyAccessToken: async () => result },
    directory: { findPrincipal: async () => principal },
  }
}

function recordingDb(rows: readonly unknown[]): Queryable & { readonly calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    query: async <Row = unknown>(): Promise<QueryResult<Row>> => {
      calls += 1
      return { rows: rows as Row[] }
    },
    exec: async (): Promise<readonly QueryResult[]> => [],
  }
}

function keyRow(token: string, overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    id: "key_1", tenant: "tenant-acme", principal_id: "principal-alice", secret_hash: hashApiKeyToken(token),
    capabilities: ["knowledge:read"], allowed_space_ids: null, metadata_scope: null, live: true, ...overrides,
  }
}

test("a token is 256 random bits with the fixed prefix and hashes to 32 bytes", () => {
  const token = generateApiKeyToken()
  expect(token).toMatch(/^mb_live_[A-Za-z0-9_-]{43}$/)
  expect(generateApiKeyToken()).not.toBe(token)
  expect(hashApiKeyToken(token)).toHaveLength(32)
})

test("a key with a metadata scope carries it into the identity, and an unparseable stored scope throws instead of passing as unscoped", async () => {
  const token = generateApiKeyToken()
  const scoped = await createApiKeyVerifier(recordingDb([keyRow(token, { metadata_scope: [["customer=acme", "customer=beta"]] })]))
    .verifyAccessToken(token)
  expect(scoped).toMatchObject({ ok: true, api_key: { key_id: "key_1", metadata_scope: [["customer=acme", "customer=beta"]] } })
  for (const broken of [[], [[]], "customer=acme", undefined]) {
    await expect(createApiKeyVerifier(recordingDb([keyRow(token, { metadata_scope: broken })])).verifyAccessToken(token)).rejects.toThrow()
  }
})

test("a malformed token does not query the database", async () => {
  const db = recordingDb([])
  const verifier = createApiKeyVerifier(db)
  for (const token of ["mb_live_short", `${API_KEY_TOKEN_PREFIX}${"a".repeat(44)}`, `${API_KEY_TOKEN_PREFIX}${"!".repeat(43)}`]) {
    expect(await verifier.verifyAccessToken(token)).toEqual({ ok: false })
  }
  expect(db.calls()).toBe(0)
})

test("a missing row or a hash mismatch is rejected, and a match yields an identity with the fixed issuer and the key id", async () => {
  const token = generateApiKeyToken()
  expect(await createApiKeyVerifier(recordingDb([])).verifyAccessToken(token)).toEqual({ ok: false })
  expect(await createApiKeyVerifier(recordingDb([keyRow(generateApiKeyToken())])).verifyAccessToken(token)).toEqual({ ok: false })
  expect(await createApiKeyVerifier(recordingDb([keyRow(token, { allowed_space_ids: ["space-a"] })])).verifyAccessToken(token)).toEqual({
    ok: true,
    identity: { issuer: API_KEY_ISSUER, subject: "key_1" },
    api_key: { key_id: "key_1", tenant_id: "tenant-acme", principal_id: "principal-alice",
      capabilities: ["knowledge:read"], allowed_space_ids: ["space-a"] },
  })
})

/** A database that answers key lookups from `rows()` and counts only those, not the `last_used_at` write. */
function lookupDb(rows: () => readonly unknown[], onLookup: () => Promise<void> = async () => undefined): Queryable & { readonly lookups: () => number } {
  let lookups = 0
  return {
    lookups: () => lookups,
    query: async <Row = unknown>(sql: string): Promise<QueryResult<Row>> => {
      if (!sql.includes("WHERE secret_hash = $1")) return { rows: [{ written: true, fresh: true }] as Row[] }
      lookups += 1
      await onLookup()
      return { rows: rows() as Row[] }
    },
    exec: async (): Promise<readonly QueryResult[]> => [],
  }
}

test("a revoked, expired or suspended key is a row that is not live: refused, and asked again on the next request", async () => {
  const token = generateApiKeyToken()
  let live = false
  const db = lookupDb(() => [keyRow(token, { live })])
  const verifier = createApiKeyVerifier(db)
  expect(await verifier.verifyAccessToken(token)).toEqual({ ok: false })
  // Lifting a suspension takes effect at once: only the absence of a key is remembered.
  live = true
  expect(await verifier.verifyAccessToken(token)).toMatchObject({ ok: true })
  live = false
  expect(await verifier.verifyAccessToken(token)).toEqual({ ok: false })
  expect(db.lookups()).toBe(3)
})

test("an unknown key costs one lookup, then none until the short memory of it runs out", async () => {
  const token = generateApiKeyToken()
  let clock = 0
  const db = lookupDb(() => [])
  const verifier = createApiKeyVerifier(db, () => clock)
  for (let attempt = 0; attempt < 50; attempt += 1) expect(await verifier.verifyAccessToken(token)).toEqual({ ok: false })
  expect(db.lookups()).toBe(1)
  // Another unknown key is its own question.
  expect(await verifier.verifyAccessToken(generateApiKeyToken())).toEqual({ ok: false })
  expect(db.lookups()).toBe(2)
  clock = 29_999
  await verifier.verifyAccessToken(token)
  expect(db.lookups()).toBe(2)
  clock = 30_000
  await verifier.verifyAccessToken(token)
  expect(db.lookups()).toBe(3)
})

test("copies of one unknown key that arrive together share a single lookup", async () => {
  const token = generateApiKeyToken()
  const db = lookupDb(() => [])
  const verifier = createApiKeyVerifier(db)
  const results = await Promise.all(Array.from({ length: 40 }, () => verifier.verifyAccessToken(token)))
  expect(results.every((result) => !result.ok)).toBe(true)
  // The first three hold the slots at once; everything queued behind them is answered from memory.
  expect(db.lookups()).toBe(3)
})

test("the memory of unknown keys is bounded", async () => {
  const db = lookupDb(() => [])
  const verifier = createApiKeyVerifier(db)
  const first = generateApiKeyToken()
  await verifier.verifyAccessToken(first)
  for (let index = 0; index < 10_000; index += 1) await verifier.verifyAccessToken(generateApiKeyToken())
  // Filling the set cleared it, so the first token is asked about again instead of the set growing without limit.
  const before = db.lookups()
  await verifier.verifyAccessToken(first)
  expect(db.lookups()).toBe(before + 1)
})

test("random tokens hold at most three lookups at once, and a key that verified before does not queue behind them", async () => {
  const known = generateApiKeyToken()
  let rows: readonly unknown[] = [keyRow(known)]
  let running = 0
  let peak = 0
  const release: (() => void)[] = []
  let hold = false
  const db = lookupDb(() => rows, async () => {
    if (!hold) return
    running += 1
    peak = Math.max(peak, running)
    await new Promise<void>((resolve) => { release.push(resolve) })
    running -= 1
  })
  const verifier = createApiKeyVerifier(db)
  expect(await verifier.verifyAccessToken(known)).toMatchObject({ ok: true })

  hold = true
  rows = []
  const flood = Array.from({ length: 25 }, () => verifier.verifyAccessToken(generateApiKeyToken()))
  await new Promise((resolve) => setImmediate(resolve))
  expect(running).toBe(3)

  // The proven key goes straight to the database while the flood is parked.
  rows = [keyRow(known)]
  const signedIn = verifier.verifyAccessToken(known)
  await new Promise((resolve) => setImmediate(resolve))
  expect(running).toBe(4)
  release.pop()?.()
  expect(await signedIn).toMatchObject({ ok: true })

  rows = []
  while (release.length > 0 || running > 0) {
    release.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
  }
  expect((await Promise.all(flood)).every((result) => !result.ok)).toBe(true)
  expect(peak).toBe(4)
  expect(db.lookups()).toBe(1 + 25 + 1)
})

test("a corrupted stored capability fails loudly instead of meaning no capability", async () => {
  const token = generateApiKeyToken()
  await expect(createApiKeyVerifier(recordingDb([keyRow(token, { capabilities: ["knowledge:everything"] })])).verifyAccessToken(token))
    .rejects.toThrow()
})

test("the composite verifier routes by prefix and the OIDC path returns the underlying verifier's object", async () => {
  const oidcResult: TokenVerificationResult = { ok: true, identity: IDENTITY, delegation: DELEGATION }
  const seen: string[] = []
  const oidc: IdentityTokenVerifier = { verifyAccessToken: async (token) => { seen.push(`oidc:${token}`); return oidcResult } }
  const apiKeys: IdentityTokenVerifier = { verifyAccessToken: async (token) => { seen.push(`key:${token}`); return { ok: false } } }
  const composite = createCompositeTokenVerifier({ apiKeys, oidc })
  expect(await composite.verifyAccessToken("eyJhbGciOi.jwt.value")).toBe(oidcResult)
  expect(await composite.verifyAccessToken("mb_live_x")).toEqual({ ok: false })
  expect(seen).toEqual(["oidc:eyJhbGciOi.jwt.value", "key:mb_live_x"])
})

test("the OIDC AuthContext is byte-identical: no `api_key` field and the same field order", async () => {
  const plain = await resolveAuthContext({ authorization: "Bearer jwt" }, services({ ok: true, identity: IDENTITY }))
  expect(JSON.stringify(plain)).toBe(
    '{"principal_id":"principal-alice","tenant_id":"tenant-acme","roles":["member"],"entitlements":["plan:pro"],'
    + '"capabilities":["knowledge:read","knowledge:write"]}',
  )
  const delegated = await resolveAuthContext(
    { authorization: "Bearer jwt" }, services({ ok: true, identity: IDENTITY, delegation: DELEGATION }))
  expect(JSON.stringify(delegated)).toBe(
    '{"principal_id":"principal-alice","tenant_id":"tenant-acme","roles":["member"],"entitlements":["plan:pro"],'
    + '"capabilities":["knowledge:read","knowledge:write"],"delegation":{"marker":"v1","grant_id":"grant-1","grant_version":3,'
    + '"actions":["read","write"],"space_ids":["space-a"],"jti":"jti-1","client_id":"client-1"}}',
  )
})

test("authorization SQL and idempotency keys are byte-identical under OIDC and delegation", () => {
  const session: AuthContext = { ...PRINCIPAL, capabilities: ["knowledge:read"] }
  const delegated: AuthContext = { ...session, delegation: DELEGATION }
  expect(spaceAccessMode(session)).toBe("acl")
  expect(spaceAccessMode(delegated)).toBe("owner")
  expect(ownerSpaceAccessMode(session)).toBe("owner")
  expect(spaceAccessPredicate("l", "$2", spaceAccessMode(session))).toBe(spaceAccessPredicate("l", "$2"))
  expect(spaceAccessPredicate("l", "$2", spaceAccessMode(session))).not.toContain("ARRAY[")
  expect(scopedIdempotencyKey(session, "k")).toBe("cloud:principal-alice:k")
  expect(scopedIdempotencyKey(delegated, "k")).toBe("cloud:principal-alice:grant:grant-1:k")
  expect(authWriteIdentity(session)).toEqual({ tenantId: "tenant-acme", principalId: "principal-alice" })
  // A principal with the agent role that connects through OIDC is not a key agent, so it has no private memory
  // reference.
  const agentSession: AuthContext = { ...session, roles: ["agent"] }
  expect(agentMemoryRef(agentSession)).toBeUndefined()
  expect(authWriteIdentity(agentSession)).toEqual({ tenantId: "tenant-acme", principalId: "principal-alice" })
  expect(agentMemoryRef(delegated)).toBe("grant-1")
  const params: unknown[] = []
  expect(agentMemoryVisibilitySql("e", params, "principal-alice", agentMemoryRef(session)))
    .toContain("memory_owner.owner_principal_id = $1")
  expect(params).toEqual(["principal-alice"])
})

test("a key's effective capabilities are the intersection of the principal's and the key's", async () => {
  const context = await resolveAuthContext({ authorization: "Bearer token" }, services({
    ok: true,
    identity: { issuer: API_KEY_ISSUER, subject: "key_1" },
    api_key: { key_id: "key_1", tenant_id: "tenant-acme", principal_id: "principal-alice",
      capabilities: ["knowledge:read", "knowledge:manage"], allowed_space_ids: ["space-a"] },
  }))
  expect(context.capabilities).toEqual(["knowledge:read"])
  expect(context.api_key).toEqual({ key_id: "key_1", allowed_space_ids: ["space-a"] })
})

test("an identity row whose principal or tenant differs from the key row returns 401", async () => {
  const apiKey = { key_id: "key_1", tenant_id: "tenant-acme", principal_id: "principal-other", capabilities: ["knowledge:read"] } as const
  await expect(resolveAuthContext({ authorization: "Bearer token" }, services({
    ok: true, identity: { issuer: API_KEY_ISSUER, subject: "key_1" }, api_key: apiKey,
  }))).rejects.toMatchObject({ code: "unauthorized", status: 401 })
  await expect(resolveAuthContext({ authorization: "Bearer token" }, services({
    ok: true, identity: { issuer: API_KEY_ISSUER, subject: "key_1" },
    api_key: { ...apiKey, principal_id: "principal-alice", tenant_id: "tenant-other" },
  }))).rejects.toMatchObject({ code: "unauthorized", status: 401 })
})

test("a narrowed key does not enter owner mode: the ACL path stays and is intersected with the Space set", () => {
  const auth: AuthContext = { ...PRINCIPAL, capabilities: [], api_key: { key_id: "key_1", allowed_space_ids: ["col_a", "col_b"] } }
  const predicate = spaceAccessPredicate("l", "$2", spaceAccessMode(auth))
  expect(predicate).toContain("visible_acl")
  expect(predicate).toContain("l.id = ANY(ARRAY['col_a', 'col_b']::text[])")
  expect(spaceAccessPredicate("l", "$2", ownerSpaceAccessMode(auth))).not.toContain("visible_acl")
  expect(authSpaceBound(auth)).toEqual(["col_a", "col_b"])
  expect(authSpaceBound({ ...auth, delegation: DELEGATION })).toEqual(["space-a"])
})

test("a key that is not narrowed leaves the access check unchanged", () => {
  const auth: AuthContext = { ...PRINCIPAL, capabilities: [], api_key: { key_id: "key_1" } }
  expect(spaceAccessMode(auth)).toBe("acl")
  expect(authSpaceBound(auth)).toBeUndefined()
  expect(() => assertNotSpaceBoundKey(auth, "x")).not.toThrow()
  expect(() => assertNotApiKey(auth, "x")).toThrow()
})

test("a Space id with characters outside the allowlist is not interpolated into SQL", () => {
  const auth: AuthContext = { ...PRINCIPAL, capabilities: [], api_key: { key_id: "key_1", allowed_space_ids: ["col'; DROP TABLE x;--"] } }
  expect(() => spaceAccessPredicate("l", "$2", spaceAccessMode(auth))).toThrow("unsupported identifier")
})

test("a key gets the same boundary answers as delegation: 404 out of bounds, 403 for creating a Space", () => {
  const auth: AuthContext = { ...PRINCIPAL, capabilities: [], api_key: { key_id: "key_1", allowed_space_ids: ["col_a"] } }
  expect(() => assertDelegatedSpaces(auth, ["col_a"])).not.toThrow()
  expect(() => assertDelegatedSpaces(auth, ["col_a", "col_b"])).toThrow(expect.objectContaining({ status: 404 }))
  expect(() => assertNotDelegated(auth, "create a Space")).toThrow(expect.objectContaining({ status: 403 }))
  expect(() => assertNotSpaceBoundKey(auth, "export")).toThrow(expect.objectContaining({ status: 403 }))
})

test("idempotency keys are separated per key, and the write identity carries the key and the agent principal", () => {
  const human: AuthContext = { ...PRINCIPAL, capabilities: [], api_key: { key_id: "key_1", allowed_space_ids: ["col_a"] } }
  expect(scopedIdempotencyKey(human, "k")).toBe("cloud:principal-alice:key:key_1:k")
  expect(authWriteIdentity(human)).toEqual({
    tenantId: "tenant-acme", principalId: "principal-alice", apiKey: { keyId: "key_1", spaceIds: ["col_a"] },
  })
  const agent: AuthContext = { ...human, roles: ["agent"] }
  expect(authWriteIdentity(agent)).toEqual({
    tenantId: "tenant-acme", principalId: "principal-alice",
    apiKey: { keyId: "key_1", spaceIds: ["col_a"] }, agentPrincipalId: "principal-alice",
  })
  expect(agentMemoryRef(agent)).toBe("principal-alice")
})
